-- 015_automatic_withdrawals.sql
-- Non-destructive forward migration for automatic internal withdrawal settlement.
-- Adds 'withdrawal_debit' to public.inventory_movements.movement_type CHECK constraint
-- while preserving all existing tables, balances, inventory, and historical records.

DO $$
DECLARE
  v_constraint RECORD;
BEGIN
  FOR v_constraint IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.inventory_movements'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ~* 'movement_type'
  LOOP
    EXECUTE format('ALTER TABLE public.inventory_movements DROP CONSTRAINT IF EXISTS %I', v_constraint.conname);
  END LOOP;
END $$;

ALTER TABLE public.inventory_movements
  ADD CONSTRAINT inventory_movements_movement_type_check
  CHECK (movement_type IN (
    'funding_credit',
    'trade_reserve',
    'trade_release',
    'trade_debit',
    'trade_acquire',
    'withdrawal_debit',
    'reconciliation_adjustment',
    'reversal'
  ));
