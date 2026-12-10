-- 013_phase1_financial_controls.sql
-- Phase 1 Financial Controls:
--   1. Bind price_quotes to exact requested_amount, quoted_receive_amount, quoted_fee_amount,
--      and quoted_usd_equivalent so execution cannot alter quoted amounts or terms.
--   2. Prevent duplicate inventory credits from a single treasury_funding_records entry.
--   3. Prevent multiple reversals against a single ledger_transactions entry and duplicate
--      ledger adjustments against a single treasury_funding_records source.

ALTER TABLE public.price_quotes
  ADD COLUMN IF NOT EXISTS requested_amount NUMERIC(36, 18) CHECK (requested_amount IS NULL OR requested_amount > 0),
  ADD COLUMN IF NOT EXISTS quoted_receive_amount NUMERIC(36, 18) CHECK (quoted_receive_amount IS NULL OR quoted_receive_amount > 0),
  ADD COLUMN IF NOT EXISTS quoted_fee_amount NUMERIC(36, 18) CHECK (quoted_fee_amount IS NULL OR quoted_fee_amount >= 0),
  ADD COLUMN IF NOT EXISTS quoted_usd_equivalent NUMERIC(36, 18) CHECK (quoted_usd_equivalent IS NULL OR quoted_usd_equivalent > 0);

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_movements_funding_credit
  ON public.inventory_movements (funding_record_id)
  WHERE funding_record_id IS NOT NULL AND movement_type = 'funding_credit';

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_transactions_reversal_of_tx
  ON public.ledger_transactions (reversal_of_tx_id)
  WHERE reversal_of_tx_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_transactions_treasury_funding_source
  ON public.ledger_transactions (source_account)
  WHERE source_account LIKE 'treasury_funding:%';
