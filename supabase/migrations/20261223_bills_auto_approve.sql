-- Bills phase 4 (tech spec §28.10): auto-approve per trade.
-- A trade's invoices can approve themselves once the owner switches it on
-- (off until then; suggested once the owner's own decisions on that trade's
-- invoices clear the bar for money). Only invoices with no checks failing at
-- all — never over the allocation, never with bank details changed or
-- unverified. Each one shows in Done for you (auto_actions) with an undo,
-- and an undo turns the trade's switch straight back off.

ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS auto_approved BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.trade_auto_approve (
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  trade_id UUID NOT NULL REFERENCES public.trades(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT false,
  changed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  changed_at TIMESTAMPTZ,
  -- Asked whether to switch it on (and "Not now")
  suggested_at TIMESTAMPTZ,
  dismissed_at TIMESTAMPTZ,
  -- Why it last went off by itself (an undo)
  off_reason TEXT,
  PRIMARY KEY (tenant_id, trade_id)
);

ALTER TABLE public.trade_auto_approve ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.trade_auto_approve FROM anon, authenticated;

-- Done for you: an invoice approved by itself
ALTER TABLE public.auto_actions DROP CONSTRAINT IF EXISTS auto_actions_kind_check;
ALTER TABLE public.auto_actions ADD CONSTRAINT auto_actions_kind_check CHECK (kind IN ('trade_visit', 'bill_approved'));
ALTER TABLE public.auto_actions DROP CONSTRAINT IF EXISTS auto_actions_source_check;
ALTER TABLE public.auto_actions ADD CONSTRAINT auto_actions_source_check CHECK (source IN ('sent_email', 'bill'));
