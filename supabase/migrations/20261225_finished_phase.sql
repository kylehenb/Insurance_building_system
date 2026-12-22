-- The Finished phase (tech spec §23.15, lib/jobs/phase.ts): everything is done
-- and invoiced and only payment is still to be recorded. Closed is once it is.
-- Jobs aren't all worked out again here: each moves when something on it changes.

ALTER TABLE jobs DROP CONSTRAINT IF EXISTS jobs_phase_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_phase_check
  CHECK (phase IN ('awaiting_attendance', 'assessment', 'awaiting_decision', 'awaiting_signature', 'in_repair', 'invoicing', 'finished', 'closed'));

-- Work sent out after the works were invoiced puts a job back in repair, so work orders flag it too
DROP TRIGGER IF EXISTS trg_work_orders_phase ON work_orders;
CREATE TRIGGER trg_work_orders_phase AFTER INSERT OR UPDATE OF status, job_id OR DELETE ON work_orders
  FOR EACH ROW EXECUTE FUNCTION public.mark_job_phase_stale();
