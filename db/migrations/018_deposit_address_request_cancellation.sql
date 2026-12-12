-- 018_deposit_address_request_cancellation.sql
-- Adds administrator cancellation attribution and optional reason tracking
-- on deposit_address_requests while preserving strict least-privilege grants.

ALTER TABLE public.deposit_address_requests
  ADD COLUMN IF NOT EXISTS cancelled_by UUID,
  ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancel_reason TEXT;

REVOKE ALL ON TABLE public.deposit_address_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.deposit_address_requests TO authenticated;
