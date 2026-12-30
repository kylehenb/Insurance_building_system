-- Where a trade's remittances go, when it isn't their main email (tech spec §28.9).
-- Left empty for most trades: empty means contact_email is used, so a change to
-- the main email carries through.
ALTER TABLE public.trades ADD COLUMN IF NOT EXISTS accounts_email TEXT;
COMMENT ON COLUMN public.trades.accounts_email IS 'Accounts email(s) for remittances, comma separated. NULL = use contact_email.';
