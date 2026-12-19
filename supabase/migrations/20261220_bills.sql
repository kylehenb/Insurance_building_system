-- Trade and supplier invoices — "bills" (tech spec §28, docs/trade-invoices-plan.md).
--
-- Bills are what IRC pays: trade and supplier invoices that arrive by email,
-- are read and matched to a job and work order, checked against the
-- allocation, then approved (or declined) by the owner and paid. They're kept
-- apart from `invoices` (what IRC bills insurers), which many screens and the
-- job's stage logic read without looking at direction.
--
-- Bank details are protected: the browser can't read or write them, and a
-- trade's account only changes through an approved change (trade_bank_changes,
-- never deleted) — a changed account on an invoice is a known scam.

CREATE TABLE IF NOT EXISTS public.bills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id),
  job_id UUID REFERENCES public.jobs(id),
  work_order_id UUID REFERENCES public.work_orders(id),
  trade_id UUID REFERENCES public.trades(id),
  -- Who it's from, as on the invoice / email
  supplier_name TEXT,
  from_email TEXT,
  kind TEXT NOT NULL DEFAULT 'final' CHECK (kind IN ('deposit', 'progress', 'final', 'supplier')),
  invoice_number TEXT,
  invoice_date DATE,
  -- The due date printed on the invoice: shown for information only
  stated_due_date DATE,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- When IRC pays it by: received + 14 days, whatever the invoice says (deposits: straight away)
  pay_by DATE,
  abn TEXT,
  amount_ex_gst NUMERIC,
  gst NUMERIC,
  amount_inc_gst NUMERIC,
  -- What will be paid (inc GST) when it differs from the invoice — part-paid or corrected
  amount_to_pay NUMERIC,
  -- Bank details printed on the invoice (compared with the trade's verified account)
  bank_bsb TEXT,
  bank_account_number TEXT,
  bank_account_name TEXT,
  reference_text TEXT,
  site_address TEXT,
  description TEXT,
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('needs_matching', 'received', 'approved', 'rejected', 'paid')),
  on_hold BOOLEAN NOT NULL DEFAULT false,
  -- The checks' results (lib/bills/checks.ts), worked out again whenever the bill changes
  flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  match_candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
  match_source TEXT,
  -- The AI's reading as it was, kept beside any edit (learning module)
  ai_reading JSONB,
  read_status TEXT NOT NULL DEFAULT 'read' CHECK (read_status IN ('read', 'failed', 'manual')),
  communication_id UUID,
  gmail_message_id TEXT,
  pdf_storage_path TEXT,
  pdf_filename TEXT,
  pdf_hash TEXT,
  over_allocation_reason TEXT CHECK (over_allocation_reason IN ('variation', 'scope_change', 'absorb')),
  decision_note TEXT,
  decline_reason TEXT,
  decided_at TIMESTAMPTZ,
  decided_by UUID REFERENCES public.users(id),
  paid_at DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One bill per stored attachment, so a re-run of the same email never doubles up
CREATE UNIQUE INDEX IF NOT EXISTS bills_one_per_file ON public.bills (tenant_id, pdf_storage_path) WHERE pdf_storage_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS bills_status ON public.bills (tenant_id, status, pay_by);
CREATE INDEX IF NOT EXISTS bills_work_order ON public.bills (tenant_id, work_order_id);
CREATE INDEX IF NOT EXISTS bills_job ON public.bills (tenant_id, job_id);
CREATE INDEX IF NOT EXISTS bills_trade_number ON public.bills (tenant_id, trade_id, invoice_number);
CREATE INDEX IF NOT EXISTS bills_hash ON public.bills (tenant_id, pdf_hash);

ALTER TABLE public.bills ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bills FROM anon, authenticated;

-- A trade's verified bank account: the only one money is ever sent to
CREATE TABLE IF NOT EXISTS public.trade_bank_accounts (
  trade_id UUID PRIMARY KEY REFERENCES public.trades(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL REFERENCES public.tenants(id),
  bsb TEXT NOT NULL CHECK (bsb ~ '^[0-9]{6}$'),
  account_number TEXT NOT NULL CHECK (account_number ~ '^[0-9]{5,9}$'),
  account_name TEXT,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_by UUID REFERENCES public.users(id),
  change_id UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trade_bank_accounts_tenant ON public.trade_bank_accounts (tenant_id);
ALTER TABLE public.trade_bank_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.trade_bank_accounts FROM anon, authenticated;

-- Every proposed account for a trade (first one, or a change) and what was decided. Never deleted.
CREATE TABLE IF NOT EXISTS public.trade_bank_changes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id),
  trade_id UUID NOT NULL REFERENCES public.trades(id),
  -- The verified account when it was proposed (null: the trade had none)
  old_bsb TEXT,
  old_account_number TEXT,
  old_account_name TEXT,
  bsb TEXT NOT NULL,
  account_number TEXT NOT NULL,
  account_name TEXT,
  source TEXT NOT NULL CHECK (source IN ('invoice', 'email_sweep', 'manual')),
  source_bill_id UUID REFERENCES public.bills(id),
  source_note TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'superseded')),
  -- For a change to an account: who at the trade confirmed it, by phone on the number on file
  confirmed_with TEXT,
  decided_at TIMESTAMPTZ,
  decided_by UUID REFERENCES public.users(id),
  decision_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS trade_bank_changes_pending ON public.trade_bank_changes (tenant_id, status, trade_id);
ALTER TABLE public.trade_bank_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.trade_bank_changes FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.trade_bank_changes_keep() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  RAISE EXCEPTION 'Bank detail changes are a permanent record and can''t be deleted';
END $$;
DROP TRIGGER IF EXISTS trg_trade_bank_changes_keep ON public.trade_bank_changes;
CREATE TRIGGER trg_trade_bank_changes_keep BEFORE DELETE ON public.trade_bank_changes
  FOR EACH ROW EXECUTE FUNCTION public.trade_bank_changes_keep();
REVOKE EXECUTE ON FUNCTION public.trade_bank_changes_keep() FROM PUBLIC, anon, authenticated;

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
      ('inspector', 'bills.bank_details', 'blocked')
    ) AS b(role, action, level)
     WHERE b.role = v_role AND b.action = p_action;
  END IF;
  RETURN coalesce(v_level, 'blocked');
END
$$;

REVOKE ALL ON FUNCTION public.user_permission_level(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_permission_level(text) TO authenticated, service_role;
