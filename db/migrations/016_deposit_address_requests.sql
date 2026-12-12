-- 016_deposit_address_requests.sql
-- Adds persistent customer deposit address requests and single-pending-request uniqueness
-- per (user_id, asset_symbol, network_code) with strict RLS and least-privilege grants.

CREATE TABLE IF NOT EXISTS public.deposit_address_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  asset_symbol VARCHAR(16) NOT NULL REFERENCES public.assets(symbol),
  network_code VARCHAR(32) NOT NULL REFERENCES public.networks(code),
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'FULFILLED', 'CANCELLED')),
  assigned_address_id UUID REFERENCES public.deposit_addresses(id) ON DELETE SET NULL,
  fulfilled_by UUID,
  fulfilled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_deposit_address_requests_pending
  ON public.deposit_address_requests (user_id, asset_symbol, network_code)
  WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_deposit_address_requests_status_created
  ON public.deposit_address_requests (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_deposit_address_requests_user_created
  ON public.deposit_address_requests (user_id, created_at DESC);

REVOKE ALL ON TABLE public.deposit_address_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.deposit_address_requests TO authenticated;

ALTER TABLE public.deposit_address_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS deposit_address_requests_select_own ON public.deposit_address_requests;
CREATE POLICY deposit_address_requests_select_own ON public.deposit_address_requests
  FOR SELECT TO authenticated
  USING (
    (auth.uid() = user_id AND public.is_active_account())
    OR public.is_admin_user()
  );
