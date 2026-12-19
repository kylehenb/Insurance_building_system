-- Payment runs (§28.9): a remittance being sent is claimed as 'sending', so
-- two clicks can't email the trade twice. (Already in 20261222_payment_runs.sql
-- for a fresh database; this brings an existing one up to it.)
ALTER TABLE public.payment_run_lines DROP CONSTRAINT IF EXISTS payment_run_lines_remittance_status_check;
ALTER TABLE public.payment_run_lines ADD CONSTRAINT payment_run_lines_remittance_status_check CHECK (remittance_status IN ('not_sent', 'sending', 'sent', 'failed', 'no_email'));
