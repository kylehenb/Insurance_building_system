-- When the one-off bank details sweep (lib/bills/bank-changes.ts) looked
-- through a trade's past invoice emails, found anything or not, so each
-- trade is looked at once.
ALTER TABLE public.trades ADD COLUMN IF NOT EXISTS bank_sweep_checked_at TIMESTAMPTZ;
