-- 010_simplified_platform_upgrade.sql
-- Forward migration for Simplified Platform Upgrade:
--   1. Instant internal trading & crypto-to-crypto conversions ledger/table support
--   2. Persistent market_settings configuration
--   3. Referral & invitation rewards schema, anti-abuse flagging & atomic crediting guards
--   4. Remove KYC restriction on manual_purchase_orders INSERT trigger (preserve active account check)
--   5. Closed-account write guards & strict least-privilege RLS on all new tables
-- Historical migrations 001-009 remain completely unmodified.

-- =============================================================================
-- 1. Extend Ledger Transaction Types & Notification Categories
-- =============================================================================
ALTER TABLE public.ledger_transactions
  DROP CONSTRAINT IF EXISTS ledger_transactions_type_check;
ALTER TABLE public.ledger_transactions
  ADD CONSTRAINT ledger_transactions_type_check
  CHECK (type IN (
    'deposit_credit',
    'withdrawal_reserve',
    'withdrawal_release',
    'withdrawal_settle',
    'withdrawal_refund',
    'spot_buy',
    'spot_sell',
    'crypto_convert',
    'referral_reward',
    'trading_fee',
    'adjustment',
    'reversal'
  ));

ALTER TABLE public.notification_campaigns
  DROP CONSTRAINT IF EXISTS notification_campaigns_category_check;
ALTER TABLE public.notification_campaigns
  ADD CONSTRAINT notification_campaigns_category_check
  CHECK (category IN ('Account', 'Deposit', 'Withdrawal', 'KYC', 'Market', 'Trade', 'Referral', 'Compliance', 'Notice'));

ALTER TABLE public.notifications
  DROP CONSTRAINT IF EXISTS notifications_category_check;
ALTER TABLE public.notifications
  ADD CONSTRAINT notifications_category_check
  CHECK (category IN ('Account', 'Deposit', 'Withdrawal', 'KYC', 'Market', 'Trade', 'Referral', 'Compliance', 'Notice'));

-- =============================================================================
-- 2. Extend price_quotes & Create Conversions + Market Settings Tables
-- =============================================================================
ALTER TABLE public.price_quotes
  ALTER COLUMN pair_symbol DROP NOT NULL;

ALTER TABLE public.price_quotes
  DROP CONSTRAINT IF EXISTS price_quotes_side_check;
ALTER TABLE public.price_quotes
  ADD CONSTRAINT price_quotes_side_check
  CHECK (side IN ('buy', 'sell', 'convert'));

ALTER TABLE public.price_quotes
  ADD COLUMN IF NOT EXISTS quote_kind VARCHAR(16) NOT NULL DEFAULT 'spot'
    CHECK (quote_kind IN ('spot', 'convert')),
  ADD COLUMN IF NOT EXISTS from_asset VARCHAR(16) REFERENCES public.assets(symbol),
  ADD COLUMN IF NOT EXISTS to_asset VARCHAR(16) REFERENCES public.assets(symbol);

CREATE TABLE IF NOT EXISTS public.conversions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  from_asset VARCHAR(16) NOT NULL REFERENCES public.assets(symbol),
  to_asset VARCHAR(16) NOT NULL REFERENCES public.assets(symbol),
  from_amount NUMERIC(36, 18) NOT NULL CHECK (from_amount > 0),
  to_amount NUMERIC(36, 18) NOT NULL CHECK (to_amount > 0),
  raw_rate NUMERIC(36, 18) NOT NULL CHECK (raw_rate > 0),
  execution_rate NUMERIC(36, 18) NOT NULL CHECK (execution_rate > 0),
  spread_bps INTEGER NOT NULL DEFAULT 0 CHECK (spread_bps >= 0 AND spread_bps <= 2000),
  fee_asset VARCHAR(16) NOT NULL REFERENCES public.assets(symbol),
  fee_amount NUMERIC(36, 18) NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
  quote_id UUID REFERENCES public.price_quotes(id),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_conversions_distinct_assets CHECK (from_asset <> to_asset)
);

CREATE INDEX IF NOT EXISTS idx_conversions_user_created
  ON public.conversions (user_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_immutable_conversions ON public.conversions;
CREATE TRIGGER trg_immutable_conversions
  BEFORE UPDATE OR DELETE ON public.conversions
  FOR EACH ROW EXECUTE FUNCTION public.prevent_immutable_record_mutation();

CREATE TABLE IF NOT EXISTS public.market_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  provider_name VARCHAR(64) NOT NULL DEFAULT 'Kraken Spot Market Feed',
  provider_status VARCHAR(16) NOT NULL DEFAULT 'live' CHECK (provider_status IN ('live', 'delayed', 'unavailable')),
  refresh_interval_seconds INTEGER NOT NULL DEFAULT 10 CHECK (refresh_interval_seconds >= 5 AND refresh_interval_seconds <= 300),
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.market_settings (id, provider_name, provider_status, refresh_interval_seconds)
VALUES (1, 'Kraken Spot Market Feed', 'live', 10)
ON CONFLICT (id) DO NOTHING;

-- =============================================================================
-- 3. Referral Codes, Attribution, Settings & Atomic Rewards
-- =============================================================================
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS referral_code VARCHAR(24),
  ADD COLUMN IF NOT EXISTS referred_by_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS referred_at TIMESTAMPTZ;

CREATE UNIQUE INDEX IF NOT EXISTS uq_profiles_referral_code
  ON public.profiles (referral_code)
  WHERE referral_code IS NOT NULL;

CREATE OR REPLACE FUNCTION public.generate_referral_code()
RETURNS VARCHAR(24)
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  candidate VARCHAR(24);
BEGIN
  LOOP
    candidate := 'FD-' || UPPER(SUBSTRING(REPLACE(gen_random_uuid()::TEXT, '-', ''), 1, 8));
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM public.profiles WHERE referral_code = candidate
    );
  END LOOP;
  RETURN candidate;
END;
$$;

REVOKE ALL ON FUNCTION public.generate_referral_code() FROM PUBLIC, anon, authenticated;

UPDATE public.profiles
SET referral_code = public.generate_referral_code()
WHERE referral_code IS NULL;

CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_public_id VARCHAR(20);
  v_ref_code VARCHAR(24);
  v_full_name TEXT;
  v_phone TEXT;
  v_lang TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM public.profiles WHERE id = NEW.id) THEN
    RETURN NEW;
  END IF;

  v_public_id := public.generate_public_user_id();
  v_ref_code := public.generate_referral_code();
  v_full_name := COALESCE(NULLIF(TRIM(NEW.raw_user_meta_data->>'full_name'), ''), split_part(COALESCE(NEW.email, 'customer'), '@', 1));
  v_phone := public.normalize_phone_e164(NEW.raw_user_meta_data->>'phone');
  v_lang := COALESCE(NULLIF(TRIM(NEW.raw_user_meta_data->>'preferred_language'), ''), 'English');

  INSERT INTO public.profiles (
    id,
    public_user_id,
    email,
    full_name,
    phone,
    totp_enabled,
    account_status,
    kyc_status,
    preferred_language,
    referral_code
  )
  VALUES (
    NEW.id,
    v_public_id,
    COALESCE(NEW.email, ''),
    v_full_name,
    v_phone,
    FALSE,
    'active',
    'not_submitted',
    v_lang,
    v_ref_code
  )
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.user_roles (user_id, role, assigned_by)
  VALUES (NEW.id, 'customer', NULL)
  ON CONFLICT (user_id, role) DO NOTHING;

  INSERT INTO public.wallet_balances (user_id, asset_symbol, available, reserved)
  SELECT NEW.id, a.symbol, 0, 0
  FROM public.assets a
  WHERE a.is_enabled = TRUE
  ON CONFLICT (user_id, asset_symbol) DO NOTHING;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_new_auth_user() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_profile_referral_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.referred_by_user_id IS NOT NULL AND NEW.referred_by_user_id = NEW.id THEN
    RAISE EXCEPTION 'Self-referral is not permitted (%).', NEW.id;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.referred_by_user_id IS NOT NULL
     AND NEW.referred_by_user_id IS DISTINCT FROM OLD.referred_by_user_id THEN
    RAISE EXCEPTION 'Referral attribution for profile (%) is immutable once set.', OLD.id;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_profile_referral_immutability() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_profile_referral_immutability ON public.profiles;
CREATE TRIGGER trg_guard_profile_referral_immutability
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.guard_profile_referral_immutability();

CREATE TABLE IF NOT EXISTS public.referral_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  reward_asset VARCHAR(16) NOT NULL DEFAULT 'USDT' REFERENCES public.assets(symbol),
  reward_amount NUMERIC(36, 18) NOT NULL DEFAULT 10 CHECK (reward_amount >= 0),
  qualifying_event VARCHAR(32) NOT NULL DEFAULT 'REGISTRATION' CHECK (qualifying_event = 'REGISTRATION'),
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.referral_settings (id, is_enabled, reward_asset, reward_amount, qualifying_event)
VALUES (1, TRUE, 'USDT', 10, 'REGISTRATION')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.referrals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  inviter_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  invitee_user_id UUID NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE RESTRICT,
  referral_code_used VARCHAR(24) NOT NULL,
  qualifying_event VARCHAR(32) NOT NULL DEFAULT 'REGISTRATION' CHECK (qualifying_event = 'REGISTRATION'),
  status VARCHAR(24) NOT NULL CHECK (status IN ('qualified', 'rewarded', 'disabled', 'ineligible', 'flagged')),
  suspicious_flag BOOLEAN NOT NULL DEFAULT FALSE,
  suspicious_reason TEXT,
  registration_ip TEXT,
  reviewed_by UUID,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_referrals_no_self CHECK (inviter_user_id <> invitee_user_id)
);

CREATE INDEX IF NOT EXISTS idx_referrals_inviter_created
  ON public.referrals (inviter_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_referrals_status_created
  ON public.referrals (status, created_at DESC);

DROP TRIGGER IF EXISTS trg_prevent_delete_referrals ON public.referrals;
CREATE TRIGGER trg_prevent_delete_referrals
  BEFORE DELETE ON public.referrals
  FOR EACH ROW EXECUTE FUNCTION public.prevent_immutable_record_mutation();

CREATE TABLE IF NOT EXISTS public.referral_rewards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  referral_id UUID NOT NULL UNIQUE REFERENCES public.referrals(id) ON DELETE RESTRICT,
  beneficiary_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  asset_symbol VARCHAR(16) NOT NULL REFERENCES public.assets(symbol),
  amount NUMERIC(36, 18) NOT NULL CHECK (amount >= 0),
  status VARCHAR(24) NOT NULL CHECK (status IN ('CREDITED', 'SKIPPED_DISABLED', 'HELD_REVIEW', 'CANCELLED')),
  ledger_tx_id UUID REFERENCES public.ledger_transactions(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_referral_rewards_credited_tx CHECK (
    status <> 'CREDITED' OR ledger_tx_id IS NOT NULL
  )
);

CREATE INDEX IF NOT EXISTS idx_referral_rewards_beneficiary_created
  ON public.referral_rewards (beneficiary_user_id, created_at DESC);

DROP TRIGGER IF EXISTS trg_prevent_delete_referral_rewards ON public.referral_rewards;
CREATE TRIGGER trg_prevent_delete_referral_rewards
  BEFORE DELETE ON public.referral_rewards
  FOR EACH ROW EXECUTE FUNCTION public.prevent_immutable_record_mutation();

-- =============================================================================
-- 4. Update Manual Purchase Trigger (Remove Mandatory KYC Block) & Closed-Account Guards
-- =============================================================================
CREATE OR REPLACE FUNCTION public.enforce_manual_purchase_order_rules()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account_status VARCHAR(20);
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'PENDING_PAYMENT' THEN
      RAISE EXCEPTION 'New manual purchase order must start in PENDING_PAYMENT (received %).', NEW.status;
    END IF;
    IF NEW.payment_tx_hash IS NOT NULL
       OR NEW.payment_submitted_at IS NOT NULL
       OR NEW.reviewed_by IS NOT NULL
       OR NEW.fulfilled_by IS NOT NULL
       OR NEW.credited_tx_id IS NOT NULL THEN
      RAISE EXCEPTION 'New manual purchase order cannot include pre-populated payment or settlement fields.';
    END IF;

    SELECT p.account_status
    INTO v_account_status
    FROM public.profiles p
    WHERE p.id = NEW.user_id
    FOR KEY SHARE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Customer profile (%) does not exist.', NEW.user_id;
    END IF;
    IF v_account_status <> 'active' THEN
      RAISE EXCEPTION 'Cannot create manual purchase order for % account (%).', v_account_status, NEW.user_id;
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE guards
  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.order_ref IS DISTINCT FROM OLD.order_ref
     OR NEW.pair_symbol IS DISTINCT FROM OLD.pair_symbol
     OR NEW.base_asset IS DISTINCT FROM OLD.base_asset
     OR NEW.quote_asset IS DISTINCT FROM OLD.quote_asset
     OR NEW.side IS DISTINCT FROM OLD.side
     OR NEW.order_type IS DISTINCT FROM OLD.order_type
     OR NEW.requested_quote_amount IS DISTINCT FROM OLD.requested_quote_amount
     OR NEW.limit_price IS DISTINCT FROM OLD.limit_price
     OR NEW.reference_price IS DISTINCT FROM OLD.reference_price
     OR NEW.fee_rate IS DISTINCT FROM OLD.fee_rate
     OR NEW.estimated_fee_usdt IS DISTINCT FROM OLD.estimated_fee_usdt
     OR NEW.estimated_crypto_amount IS DISTINCT FROM OLD.estimated_crypto_amount
     OR NEW.total_payment_amount IS DISTINCT FROM OLD.total_payment_amount
     OR NEW.payment_asset IS DISTINCT FROM OLD.payment_asset
     OR NEW.receiving_network IS DISTINCT FROM OLD.receiving_network
     OR NEW.receiving_address_id IS DISTINCT FROM OLD.receiving_address_id
     OR NEW.receiving_address IS DISTINCT FROM OLD.receiving_address
     OR NEW.receiving_memo_or_tag IS DISTINCT FROM OLD.receiving_memo_or_tag
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Immutable manual purchase order fields (%) cannot be modified after creation.', OLD.id;
  END IF;

  IF OLD.payment_submitted_at IS NOT NULL THEN
    IF NEW.payment_tx_hash IS DISTINCT FROM OLD.payment_tx_hash
       OR NEW.actual_amount_sent IS DISTINCT FROM OLD.actual_amount_sent
       OR NEW.payment_note IS DISTINCT FROM OLD.payment_note
       OR NEW.payment_submitted_at IS DISTINCT FROM OLD.payment_submitted_at THEN
      RAISE EXCEPTION 'Submitted payment details for order (%) are immutable once submitted.', OLD.id;
    END IF;
  END IF;

  IF OLD.status IN ('COMPLETED', 'REJECTED', 'CANCELLED') THEN
    RAISE EXCEPTION 'Terminal manual purchase order (%) in status % cannot be modified.', OLD.id, OLD.status;
  END IF;

  IF NEW.status = OLD.status THEN
    IF NEW.credited_tx_id IS DISTINCT FROM OLD.credited_tx_id
       OR NEW.fulfilled_by IS DISTINCT FROM OLD.fulfilled_by
       OR NEW.fulfilled_at IS DISTINCT FROM OLD.fulfilled_at
       OR NEW.final_crypto_amount IS DISTINCT FROM OLD.final_crypto_amount
       OR NEW.final_fee_usdt IS DISTINCT FROM OLD.final_fee_usdt
       OR NEW.rejection_reason IS DISTINCT FROM OLD.rejection_reason
       OR (OLD.status = 'APPROVED' AND (
         NEW.tx_hash_checked IS DISTINCT FROM OLD.tx_hash_checked
         OR NEW.address_matched IS DISTINCT FROM OLD.address_matched
         OR NEW.network_matched IS DISTINCT FROM OLD.network_matched
         OR NEW.amount_verified IS DISTINCT FROM OLD.amount_verified
         OR NEW.duplicate_clear IS DISTINCT FROM OLD.duplicate_clear
         OR NEW.reviewed_by IS DISTINCT FROM OLD.reviewed_by
         OR NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at
       )) THEN
      RAISE EXCEPTION 'Protected review or settlement fields on order (%) cannot be modified without a valid status transition.', OLD.id;
    END IF;
  ELSE
    IF NOT (
      (OLD.status = 'PENDING_PAYMENT' AND NEW.status IN ('PAYMENT_SUBMITTED', 'CANCELLED', 'REJECTED'))
      OR (OLD.status = 'PAYMENT_SUBMITTED' AND NEW.status IN ('UNDER_REVIEW', 'REJECTED'))
      OR (OLD.status = 'UNDER_REVIEW' AND NEW.status IN ('APPROVED', 'REJECTED'))
      OR (OLD.status = 'APPROVED' AND NEW.status IN ('COMPLETED', 'REJECTED'))
    ) THEN
      RAISE EXCEPTION 'Invalid manual purchase status transition: % -> %.', OLD.status, NEW.status;
    END IF;
  END IF;

  IF NEW.status = 'PAYMENT_SUBMITTED' THEN
    IF NEW.payment_tx_hash IS NULL OR LENGTH(TRIM(NEW.payment_tx_hash)) < 10 THEN
      RAISE EXCEPTION 'Valid payment_tx_hash is required to mark order PAYMENT_SUBMITTED.';
    END IF;
    IF NEW.actual_amount_sent IS NULL OR NEW.actual_amount_sent <= 0 THEN
      RAISE EXCEPTION 'Positive actual_amount_sent is required to mark order PAYMENT_SUBMITTED.';
    END IF;
    NEW.payment_submitted_at := COALESCE(NEW.payment_submitted_at, NOW());
  END IF;

  IF NEW.status = 'APPROVED' THEN
    IF NOT (
      NEW.tx_hash_checked AND NEW.address_matched AND NEW.network_matched AND NEW.amount_verified AND NEW.duplicate_clear
    ) THEN
      RAISE EXCEPTION 'All verification checklist checks must be true before approving order (%).', OLD.id;
    END IF;
  END IF;

  IF NEW.status <> 'COMPLETED' AND (NEW.credited_tx_id IS NOT NULL OR NEW.fulfilled_by IS NOT NULL OR NEW.fulfilled_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Settlement columns (credited_tx_id, fulfilled_by, fulfilled_at) may only be set on COMPLETED orders.';
  END IF;

  IF NEW.status IN ('PAYMENT_SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'COMPLETED') THEN
    SELECT p.account_status
    INTO v_account_status
    FROM public.profiles p
    WHERE p.id = NEW.user_id
    FOR KEY SHARE;

    IF v_account_status <> 'active' THEN
      RAISE EXCEPTION 'Cannot advance or fulfil purchase order (%) for % account.', OLD.id, v_account_status;
    END IF;
  END IF;

  NEW.updated_at := NOW();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.enforce_manual_purchase_order_rules() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.guard_closed_account_obligation_write()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account_status VARCHAR(20);
  v_owner_id UUID;
BEGIN
  IF TG_TABLE_NAME = 'referral_rewards' THEN
    IF TG_OP = 'UPDATE' AND NEW.beneficiary_user_id IS DISTINCT FROM OLD.beneficiary_user_id THEN
      RAISE EXCEPTION 'Ownership (beneficiary_user_id) of % record (%) cannot be reassigned after creation.', TG_TABLE_NAME, OLD.id;
    END IF;
    v_owner_id := NEW.beneficiary_user_id;
  ELSE
    IF TG_OP = 'UPDATE' AND NEW.user_id IS DISTINCT FROM OLD.user_id THEN
      RAISE EXCEPTION 'Ownership (user_id) of % record (%) cannot be reassigned after creation.', TG_TABLE_NAME, OLD.id;
    END IF;
    v_owner_id := NEW.user_id;
  END IF;

  SELECT p.account_status
  INTO v_account_status
  FROM public.profiles p
  WHERE p.id = v_owner_id
  FOR KEY SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Account profile (%) does not exist for % operation.', v_owner_id, TG_TABLE_NAME;
  END IF;

  IF v_account_status = 'closed' THEN
    IF TG_TABLE_NAME = 'wallet_balances' THEN
      IF TG_OP = 'INSERT' AND NEW.available = 0 AND NEW.reserved = 0 THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'Cannot create or modify wallet_balances for closed account (%).', v_owner_id;
    ELSIF TG_TABLE_NAME = 'deposit_addresses' THEN
      IF TG_OP = 'UPDATE'
         AND OLD.is_active = TRUE
         AND NEW.is_active = FALSE
         AND NEW.id IS NOT DISTINCT FROM OLD.id
         AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id
         AND NEW.asset_symbol IS NOT DISTINCT FROM OLD.asset_symbol
         AND NEW.network_code IS NOT DISTINCT FROM OLD.network_code
         AND NEW.custody_vault_id IS NOT DISTINCT FROM OLD.custody_vault_id
         AND NEW.address IS NOT DISTINCT FROM OLD.address
         AND NEW.memo_or_tag IS NOT DISTINCT FROM OLD.memo_or_tag
         AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at THEN
        RETURN NEW;
      END IF;
      RAISE EXCEPTION 'Cannot create or modify deposit_addresses for closed account (%).', v_owner_id;
    ELSE
      RAISE EXCEPTION 'Cannot create or modify % financial obligation for closed account (%).', TG_TABLE_NAME, v_owner_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.guard_closed_account_obligation_write() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_guard_closed_account_conversions ON public.conversions;
CREATE TRIGGER trg_guard_closed_account_conversions
  BEFORE INSERT OR UPDATE ON public.conversions
  FOR EACH ROW EXECUTE FUNCTION public.guard_closed_account_obligation_write();

DROP TRIGGER IF EXISTS trg_guard_closed_account_referral_rewards ON public.referral_rewards;
CREATE TRIGGER trg_guard_closed_account_referral_rewards
  BEFORE INSERT OR UPDATE ON public.referral_rewards
  FOR EACH ROW EXECUTE FUNCTION public.guard_closed_account_obligation_write();

-- =============================================================================
-- 5. Least-Privilege Grants & Row-Level Security for New Tables
-- =============================================================================
REVOKE ALL ON TABLE
  public.conversions,
  public.market_settings,
  public.referral_settings,
  public.referrals,
  public.referral_rewards
FROM anon, authenticated;

GRANT SELECT (referral_code) ON TABLE public.profiles TO authenticated;

GRANT SELECT ON TABLE
  public.conversions,
  public.market_settings,
  public.referral_settings,
  public.referrals,
  public.referral_rewards
TO authenticated;

GRANT SELECT ON TABLE
  public.market_settings,
  public.referral_settings
TO anon;

ALTER TABLE public.conversions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.market_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.referral_rewards ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS conversions_select_own ON public.conversions;
CREATE POLICY conversions_select_own ON public.conversions
  FOR SELECT TO authenticated
  USING ((auth.uid() = user_id AND public.is_active_account()) OR public.can_read_financial_records());

DROP POLICY IF EXISTS market_settings_anon_read ON public.market_settings;
CREATE POLICY market_settings_anon_read ON public.market_settings
  FOR SELECT TO anon
  USING (TRUE);

DROP POLICY IF EXISTS market_settings_authenticated_read ON public.market_settings;
CREATE POLICY market_settings_authenticated_read ON public.market_settings
  FOR SELECT TO authenticated
  USING (TRUE);

DROP POLICY IF EXISTS referral_settings_anon_read ON public.referral_settings;
CREATE POLICY referral_settings_anon_read ON public.referral_settings
  FOR SELECT TO anon
  USING (TRUE);

DROP POLICY IF EXISTS referral_settings_authenticated_read ON public.referral_settings;
CREATE POLICY referral_settings_authenticated_read ON public.referral_settings
  FOR SELECT TO authenticated
  USING (TRUE);

DROP POLICY IF EXISTS referrals_select_own ON public.referrals;
CREATE POLICY referrals_select_own ON public.referrals
  FOR SELECT TO authenticated
  USING (
    (auth.uid() = inviter_user_id AND public.is_active_account())
    OR public.can_read_financial_records()
  );

DROP POLICY IF EXISTS referral_rewards_select_own ON public.referral_rewards;
CREATE POLICY referral_rewards_select_own ON public.referral_rewards
  FOR SELECT TO authenticated
  USING (
    (auth.uid() = beneficiary_user_id AND public.is_active_account())
    OR public.can_read_financial_records()
  );
