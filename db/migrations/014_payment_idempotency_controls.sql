-- 014_payment_idempotency_controls.sql
-- Enforces database-backed idempotency across all financial/payment operations
-- (admin adjustments, inventory funding & adjustments, deposits, withdrawals,
-- Spot Buy/Sell, Convert, manual purchase orders/payments/fulfilment, and referral decisions).

CREATE TABLE IF NOT EXISTS public.payment_idempotency_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope VARCHAR(64) NOT NULL,
  actor_id UUID NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER NOT NULL CHECK (response_status >= 200 AND response_status < 300),
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_payment_idempotency_scope_key UNIQUE (scope, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_payment_idempotency_actor_created
  ON public.payment_idempotency_records (actor_id, created_at DESC);

ALTER TABLE public.payment_idempotency_records ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.payment_idempotency_records FROM PUBLIC, anon, authenticated;

ALTER TABLE public.deposits
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uq_deposits_idempotency_key
  ON public.deposits (idempotency_key)
  WHERE idempotency_key IS NOT NULL;
