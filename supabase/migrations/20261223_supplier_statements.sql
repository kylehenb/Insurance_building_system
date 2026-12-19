-- Bills phase 4 (tech spec §28.11): supplier and trade statements checked
-- against the invoices on record. A statement that arrives by email (or is
-- uploaded) is read, and each invoice it lists is compared with IRC's bills
-- from that trade or supplier: ones IRC never received, amounts that differ,
-- ones IRC declined or has already paid that they still show as owing, and
-- IRC's unpaid ones they don't list. Anything to chase raises a to-do.
-- Server only (service role): RLS on, no browser access.

CREATE TABLE IF NOT EXISTS public.supplier_statements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  trade_id UUID REFERENCES public.trades(id) ON DELETE SET NULL,
  supplier_name TEXT,
  from_email TEXT,
  statement_date DATE,
  closing_balance NUMERIC(12,2),
  -- What the statement lists: [{ type: invoice|payment|credit, number, date, amount, outstanding }]
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The comparison: [{ status, number, date, their_amount, our_amount, bill_id, bill_status, message }]
  results JSONB NOT NULL DEFAULT '[]'::jsonb,
  problem_count INTEGER NOT NULL DEFAULT 0,
  read_status TEXT NOT NULL DEFAULT 'read' CHECK (read_status IN ('read', 'failed')),
  status TEXT NOT NULL DEFAULT 'to_review' CHECK (status IN ('to_review', 'reviewed')),
  todo_card_id UUID,
  communication_id UUID,
  gmail_message_id TEXT,
  pdf_storage_path TEXT,
  pdf_filename TEXT,
  reviewed_at TIMESTAMPTZ,
  reviewed_by UUID REFERENCES public.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_statements_file ON public.supplier_statements (tenant_id, pdf_storage_path) WHERE pdf_storage_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_supplier_statements_recent ON public.supplier_statements (tenant_id, created_at DESC);

ALTER TABLE public.supplier_statements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.supplier_statements FROM anon, authenticated;
