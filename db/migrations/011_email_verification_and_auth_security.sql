-- 011_email_verification_and_auth_security.sql
-- Adds server-side TOTP pending setup / replay protection state on profiles,
-- repairs any legacy enabled TOTP rows lacking secrets, and adds an RLS-locked
-- challenge tracking table for 6-digit email verification and password recovery flows.

-- 1. Profile columns for genuine optional RFC 6238 TOTP enrollment and replay prevention
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS totp_pending_secret_encrypted TEXT,
  ADD COLUMN IF NOT EXISTS totp_last_used_step BIGINT;

-- Clean up any legacy rows marked totp_enabled = TRUE without a real encrypted secret
UPDATE public.profiles
SET totp_enabled = FALSE
WHERE totp_enabled = TRUE
  AND totp_secret_encrypted IS NULL;

-- Ensure new profile columns remain hidden from anon/authenticated Supabase client roles
REVOKE ALL (totp_pending_secret_encrypted, totp_last_used_step)
  ON TABLE public.profiles
  FROM anon, authenticated;

-- 2. Challenge tracking for 6-digit Supabase Auth OTP verification & recovery flows
-- (Supabase Auth remains authority for OTP generation and verification; this table enforces
-- resend cooldowns, attempt limits, single-use challenge consumption, and reset tokens.)
CREATE TABLE IF NOT EXISTS public.auth_email_challenges (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  challenge_type TEXT NOT NULL CHECK (challenge_type IN ('signup_verification', 'password_recovery')),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  resend_count INTEGER NOT NULL DEFAULT 1 CHECK (resend_count >= 1),
  last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  recovery_token_hash TEXT,
  recovery_token_expires_at TIMESTAMPTZ,
  recovery_token_consumed_at TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_email_challenges_lookup
  ON public.auth_email_challenges (LOWER(email), challenge_type, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_auth_email_challenges_recovery_hash
  ON public.auth_email_challenges (recovery_token_hash)
  WHERE recovery_token_hash IS NOT NULL;

REVOKE ALL ON TABLE public.auth_email_challenges FROM PUBLIC, anon, authenticated;
ALTER TABLE public.auth_email_challenges ENABLE ROW LEVEL SECURITY;

-- 3. Extend close_customer_account() so TOTP pending secrets/steps and open email challenges are cleared
CREATE OR REPLACE FUNCTION public.close_customer_account(
  p_user_id UUID,
  p_anonymize_pii BOOLEAN DEFAULT FALSE
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_public_user_id VARCHAR(20);
BEGIN
  PERFORM public.acquire_user_account_lock(p_user_id);

  SELECT public_user_id
  INTO v_public_user_id
  FROM public.profiles
  WHERE id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account profile (%) does not exist.', p_user_id;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.wallet_balances
    WHERE user_id = p_user_id
      AND (available > 0 OR reserved > 0)
  ) THEN
    RAISE EXCEPTION 'Cannot close account (%): non-zero available or reserved wallet balances remain.', p_user_id;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.spot_orders
    WHERE user_id = p_user_id
      AND status IN ('SUBMITTED', 'PARTIALLY_FILLED')
  ) THEN
    RAISE EXCEPTION 'Cannot close account (%): open spot orders remain.', p_user_id;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.withdrawals
    WHERE user_id = p_user_id
      AND status NOT IN ('COMPLETED', 'REJECTED', 'CANCELLED', 'REFUNDED')
  ) THEN
    RAISE EXCEPTION 'Cannot close account (%): in-flight withdrawal requests remain.', p_user_id;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.deposits
    WHERE user_id = p_user_id
      AND status NOT IN ('CREDITED', 'REJECTED')
  ) THEN
    RAISE EXCEPTION 'Cannot close account (%): unresolved deposit records remain.', p_user_id;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.manual_purchase_orders
    WHERE user_id = p_user_id
      AND status NOT IN ('COMPLETED', 'REJECTED', 'CANCELLED')
  ) THEN
    RAISE EXCEPTION 'Cannot close account (%): unresolved manual purchase orders remain.', p_user_id;
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.approval_requests ar
    WHERE ar.status IN ('PENDING_SECOND_APPROVAL', 'APPROVED')
      AND (
        ar.requested_by = p_user_id
        OR ar.target_id = p_user_id::TEXT
        OR ar.target_id = v_public_user_id
        OR ar.payload->>'userId' = p_user_id::TEXT
        OR ar.payload->>'user_id' = p_user_id::TEXT
        OR ar.payload->>'publicUserId' = v_public_user_id
        OR ar.payload->>'public_user_id' = v_public_user_id
        OR (
          ar.target_table = 'wallet_balances'
          AND ar.target_id IN (
            SELECT wb.id::TEXT
            FROM public.wallet_balances wb
            WHERE wb.user_id = p_user_id
          )
        )
      )
  ) THEN
    RAISE EXCEPTION 'Cannot close account (%): unresolved approval requests remain.', p_user_id;
  END IF;

  UPDATE public.deposit_addresses
  SET is_active = FALSE
  WHERE user_id = p_user_id
    AND is_active = TRUE;

  DELETE FROM public.auth_email_challenges
  WHERE user_id = p_user_id;

  UPDATE public.profiles
  SET
    account_status = 'closed',
    closed_at = COALESCE(closed_at, NOW()),
    full_name = CASE WHEN p_anonymize_pii THEN 'Closed Account' ELSE full_name END,
    email = CASE WHEN p_anonymize_pii THEN 'closed+' || v_public_user_id || '@anonymized.local' ELSE email END,
    phone = CASE WHEN p_anonymize_pii THEN NULL ELSE phone END,
    totp_enabled = FALSE,
    totp_secret_encrypted = NULL,
    totp_pending_secret_encrypted = NULL,
    totp_last_used_step = NULL,
    anonymized_at = CASE WHEN p_anonymize_pii THEN COALESCE(anonymized_at, NOW()) ELSE anonymized_at END,
    updated_at = NOW()
  WHERE id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.close_customer_account(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
