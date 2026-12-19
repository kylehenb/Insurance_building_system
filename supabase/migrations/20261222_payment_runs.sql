-- Payment runs (tech spec §28.9, docs/trade-invoices-plan.md §7): approved
-- bills grouped into a run, exported as a NAB ABA (Cemtex) file to upload to
-- NAB Connect, marked paid, and remittances emailed to each trade.
--
-- A run pays each trade's *verified* account only (trade_bank_accounts),
-- copied onto the run's lines when it's made and checked again on export.
-- Like the bills tables, the browser can't read or write these: everything
-- goes through the API with the service client.

CREATE TABLE IF NOT EXISTS public.payment_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id),
  run_number INT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'exported', 'paid', 'cancelled')),
  -- The day the money goes (the ABA file's processing date)
  pay_date DATE NOT NULL,
  total NUMERIC NOT NULL DEFAULT 0,
  note TEXT,
  created_by UUID REFERENCES public.users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  exported_at TIMESTAMPTZ,
  exported_by UUID REFERENCES public.users(id),
  export_count INT NOT NULL DEFAULT 0,
  paid_at DATE,
  marked_paid_at TIMESTAMPTZ,
  marked_paid_by UUID REFERENCES public.users(id),
  cancelled_at TIMESTAMPTZ,
  cancelled_by UUID REFERENCES public.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, run_number)
);
CREATE INDEX IF NOT EXISTS payment_runs_tenant_status ON public.payment_runs (tenant_id, status, created_at DESC);
ALTER TABLE public.payment_runs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_runs FROM anon, authenticated;

-- One line per trade in a run (its bills together, one payment)
CREATE TABLE IF NOT EXISTS public.payment_run_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id),
  run_id UUID NOT NULL REFERENCES public.payment_runs(id) ON DELETE CASCADE,
  trade_id UUID NOT NULL REFERENCES public.trades(id),
  bill_ids UUID[] NOT NULL DEFAULT '{}',
  amount NUMERIC NOT NULL,
  -- The verified account it's paid to, as it was when the run was made
  bsb TEXT NOT NULL CHECK (bsb ~ '^[0-9]{6}$'),
  account_number TEXT NOT NULL CHECK (account_number ~ '^[0-9]{5,9}$'),
  account_name TEXT NOT NULL,
  lodgement_ref TEXT NOT NULL,
  remittance_status TEXT NOT NULL DEFAULT 'not_sent' CHECK (remittance_status IN ('not_sent', 'sending', 'sent', 'failed', 'no_email')),
  remittance_sent_at TIMESTAMPTZ,
  remittance_error TEXT,
  remittance_communication_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, trade_id)
);
CREATE INDEX IF NOT EXISTS payment_run_lines_run ON public.payment_run_lines (run_id);
ALTER TABLE public.payment_run_lines ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_run_lines FROM anon, authenticated;

-- The bill's run while it's in one (draft or exported); kept once paid
ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS payment_run_id UUID REFERENCES public.payment_runs(id);
CREATE INDEX IF NOT EXISTS bills_payment_run ON public.bills (payment_run_id) WHERE payment_run_id IS NOT NULL;

-- What the ABA file needs: NAB direct entry details and the account paid from
CREATE TABLE IF NOT EXISTS public.payment_settings (
  tenant_id UUID PRIMARY KEY REFERENCES public.tenants(id),
  bank_code TEXT NOT NULL DEFAULT 'NAB' CHECK (bank_code ~ '^[A-Z]{3}$'),
  -- Direct entry user ID (APCA number) from NAB, 6 digits
  apca_id TEXT CHECK (apca_id ~ '^[0-9]{6}$'),
  -- Direct entry user name as NAB has it (up to 26 characters)
  user_name TEXT CHECK (char_length(user_name) <= 26),
  from_bsb TEXT CHECK (from_bsb ~ '^[0-9]{6}$'),
  from_account TEXT CHECK (from_account ~ '^[0-9]{5,9}$'),
  -- Shown on the trade's statement as who paid (up to 16 characters)
  remitter_name TEXT CHECK (char_length(remitter_name) <= 16),
  -- Add the balancing debit line from the account paid from (if NAB asks for it)
  self_balancing BOOLEAN NOT NULL DEFAULT false,
  -- The file's description field (up to 12 characters)
  description TEXT NOT NULL DEFAULT 'CREDITORS' CHECK (char_length(description) <= 12),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID REFERENCES public.users(id)
);
ALTER TABLE public.payment_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.payment_settings FROM anon, authenticated;

-- New permissions (lib/permissions/catalogue.ts): admin-only by default
CREATE OR REPLACE FUNCTION public.user_permission_level(p_action text)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_uid    uuid := auth.uid();
  v_tenant uuid;
  v_role   text;
  v_level  text;
BEGIN
  IF v_uid IS NULL THEN RETURN 'blocked'; END IF;
  SELECT u.tenant_id, u.role INTO v_tenant, v_role FROM public.users u WHERE u.id = v_uid;
  IF v_tenant IS NULL THEN RETURN 'blocked'; END IF;
  IF v_role = 'admin' THEN RETURN 'allowed'; END IF;
  IF v_role IS NULL OR v_role NOT IN ('office', 'inspector') THEN v_role := 'inspector'; END IF;

  SELECT o.level INTO v_level FROM public.user_permission_overrides o
   WHERE o.tenant_id = v_tenant AND o.user_id = v_uid AND o.action = p_action;
  IF v_level IS NULL THEN
    SELECT d.level INTO v_level FROM public.permission_defaults d
     WHERE d.tenant_id = v_tenant AND d.role = v_role AND d.action = p_action;
  END IF;
  IF v_level IS NULL THEN
    SELECT b.level INTO v_level FROM (VALUES
      ('office', 'jobs.notes', 'allowed'),
      ('office', 'jobs.edit', 'allowed'),
      ('office', 'jobs.change_stage', 'allowed'),
      ('office', 'orders.lodge', 'allowed'),
      ('office', 'orders.manage', 'allowed'),
      ('office', 'records.delete', 'blocked'),
      ('office', 'mail.view', 'allowed'),
      ('office', 'mail.organise', 'allowed'),
      ('office', 'mail.send', 'allowed'),
      ('office', 'actions.review', 'allowed'),
      ('office', 'send.work_orders', 'allowed'),
      ('office', 'send.documents', 'approval'),
      ('office', 'send.signing', 'approval'),
      ('office', 'send.replies', 'allowed'),
      ('office', 'financials.view', 'allowed'),
      ('office', 'invoices.manage', 'approval'),
      ('office', 'excess.decide', 'allowed'),
      ('office', 'settings.edit', 'blocked'),
      ('office', 'users.manage', 'blocked'),
      ('office', 'health.view', 'blocked'),
      ('office', 'manual.view', 'blocked'),
      ('office', 'bills.approve', 'blocked'),
      ('office', 'bills.bank_details', 'blocked'),
      ('office', 'bills.pay', 'blocked'),
      ('office', 'bills.remittance', 'blocked'),
      ('inspector', 'jobs.notes', 'allowed'),
      ('inspector', 'jobs.edit', 'allowed'),
      ('inspector', 'jobs.change_stage', 'blocked'),
      ('inspector', 'orders.lodge', 'blocked'),
      ('inspector', 'orders.manage', 'blocked'),
      ('inspector', 'records.delete', 'blocked'),
      ('inspector', 'mail.view', 'blocked'),
      ('inspector', 'mail.organise', 'blocked'),
      ('inspector', 'mail.send', 'blocked'),
      ('inspector', 'actions.review', 'blocked'),
      ('inspector', 'send.work_orders', 'blocked'),
      ('inspector', 'send.documents', 'blocked'),
      ('inspector', 'send.signing', 'blocked'),
      ('inspector', 'send.replies', 'approval'),
      ('inspector', 'financials.view', 'blocked'),
      ('inspector', 'invoices.manage', 'blocked'),
      ('inspector', 'excess.decide', 'blocked'),
      ('inspector', 'settings.edit', 'blocked'),
      ('inspector', 'users.manage', 'blocked'),
      ('inspector', 'health.view', 'blocked'),
      ('inspector', 'manual.view', 'blocked'),
      ('inspector', 'bills.approve', 'blocked'),
      ('inspector', 'bills.bank_details', 'blocked'),
      ('inspector', 'bills.pay', 'blocked'),
      ('inspector', 'bills.remittance', 'blocked')
    ) AS b(role, action, level)
     WHERE b.role = v_role AND b.action = p_action;
  END IF;
  RETURN coalesce(v_level, 'blocked');
END
$$;

REVOKE ALL ON FUNCTION public.user_permission_level(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_permission_level(text) TO authenticated, service_role;
