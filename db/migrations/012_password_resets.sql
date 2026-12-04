-- 012_password_resets.sql
-- Dedicated secure table for tracking state-based password reset tokens (Option 2 Supabase Custom SMTP).

CREATE TABLE IF NOT EXISTS public.password_resets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES public.profiles(id) ON DELETE CASCADE NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_password_resets_unconsumed
  ON public.password_resets (token_hash)
  WHERE consumed_at IS NULL;

REVOKE ALL ON TABLE public.password_resets FROM PUBLIC, anon, authenticated;
ALTER TABLE public.password_resets ENABLE ROW LEVEL SECURITY;
