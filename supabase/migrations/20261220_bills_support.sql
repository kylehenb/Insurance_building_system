-- What was found on the job that agreed to a higher amount, for an invoice
-- over its allocation (lib/bills/support.ts), kept so it's looked for once.
ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS support JSONB;
