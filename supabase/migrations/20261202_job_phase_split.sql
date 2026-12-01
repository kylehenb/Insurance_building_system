-- Job phases, split further (tech spec §23.15, lib/jobs/phase.ts):
--   awaiting_attendance — lodged, not yet attended (until the field app is
--     submitted), split out of assessment, which is now "Report & quote";
--   awaiting_signature — approved, waiting on the homeowner's signed contract
--     or scope (and excess), split out of in_repair.
-- The phase also reads signing requests now, so they flag the job too.

ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_phase_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_phase_check
  CHECK (phase IN ('awaiting_attendance', 'assessment', 'awaiting_decision', 'awaiting_signature', 'in_repair', 'invoicing', 'closed'));

DROP TRIGGER IF EXISTS trg_signing_requests_phase ON signing_requests;
CREATE TRIGGER trg_signing_requests_phase AFTER INSERT OR UPDATE OF status, stage_confirmed_at, job_id OR DELETE ON signing_requests
  FOR EACH ROW EXECUTE FUNCTION public.mark_job_phase_stale();

-- Every job worked out afresh under the new rules (the cron does 100 a minute)
UPDATE jobs SET phase_stale = true;
