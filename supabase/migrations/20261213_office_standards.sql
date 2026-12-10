-- Phase 4 of the self-improving office (docs/self-improving-office-plan.md;
-- tech spec §24.11): how fast each step on a job should happen, as the owner
-- said it. Steps without one are "as soon as possible". Measured against in
-- the health check and the briefing (slips), never learned from delays.
CREATE TABLE IF NOT EXISTS public.office_standards (
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  -- lib/learning/slips.ts SLIP_STEPS: lodged_to_booked, attended_to_report, quote_to_signature, signed_to_work_orders, repairs_to_invoice
  step TEXT NOT NULL,
  within_hours NUMERIC NOT NULL CHECK (within_hours > 0),
  -- The owner's words it came from
  said TEXT,
  updated_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, step)
);
ALTER TABLE public.office_standards ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.office_standards FROM anon, authenticated;
