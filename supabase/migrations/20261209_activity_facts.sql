-- The activity log as the learning module's record of what the office does
-- (docs/self-improving-office-plan.md, Phase 0; tech spec §6 "Who-did-what log").
-- Beside the readable summary, each entry can now say in a fixed form:
--   event   what was done, named after the matching connector tool when there
--           is one (send_for_signature, approve_quote, book_trade_visit…), so
--           work done by hand, by voice and from a card compare directly;
--           system events keep their own key (job.phase, invoice.paid…)
--   facts   the details as data (a phase move's from/to, a quote's old and
--           new status, a voice call's arguments)
--   trigger what set it off: a card (trigger_ref = the card's id) or an email
--           (trigger_ref = the communication replied to)
-- All nullable: older entries and anything that doesn't say stay as they are.
ALTER TABLE public.activity_log ADD COLUMN IF NOT EXISTS event TEXT;
ALTER TABLE public.activity_log ADD COLUMN IF NOT EXISTS facts JSONB;
ALTER TABLE public.activity_log ADD COLUMN IF NOT EXISTS trigger_kind TEXT;
ALTER TABLE public.activity_log ADD COLUMN IF NOT EXISTS trigger_ref TEXT;

ALTER TABLE public.activity_log DROP CONSTRAINT IF EXISTS activity_log_trigger_kind_check;
ALTER TABLE public.activity_log ADD CONSTRAINT activity_log_trigger_kind_check
  CHECK (trigger_kind IS NULL OR trigger_kind IN ('card', 'email'));

CREATE INDEX IF NOT EXISTS activity_log_event_idx ON public.activity_log (tenant_id, event, created_at DESC) WHERE event IS NOT NULL;
