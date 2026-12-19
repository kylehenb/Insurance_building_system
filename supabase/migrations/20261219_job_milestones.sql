-- Milestones done by a person in the app, straight from the browser (a report
-- marked complete, a quote created, a work order engaged, an invoice voided…)
-- go in the who-did-what log, so the job's ledger shows them and its card is
-- looked at again (trg_activity_plan_signal). Edits inside a record (a
-- sentence in a report, a line on a quote) are not milestones and aren't logged.
-- Server routes write with the service role (no auth.uid()) and log their own
-- actions with recordOperation, so they're not counted twice.

CREATE OR REPLACE FUNCTION public.log_job_milestone() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  who UUID := auth.uid();
  kind TEXT := CASE TG_TABLE_NAME WHEN 'quotes' THEN 'Quote' WHEN 'reports' THEN 'Report' WHEN 'invoices' THEN 'Invoice'
                 WHEN 'work_orders' THEN 'Work order' ELSE 'Inspection' END;
  ref TEXT := nullif(to_jsonb(NEW) ->> (CASE TG_TABLE_NAME WHEN 'work_orders' THEN 'work_order' ELSE rtrim(TG_TABLE_NAME, 's') END || '_ref'), '');
  what TEXT;
BEGIN
  IF who IS NULL OR NEW.job_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IS NOT DISTINCT FROM NEW.status THEN RETURN NEW; END IF;
  -- Midcity's jobs are another business (lib/jobs/field-app.ts)
  IF EXISTS (SELECT 1 FROM jobs WHERE id = NEW.job_id AND insurer = 'Midcity') THEN RETURN NEW; END IF;
  what := concat_ws(' ', kind, ref) || CASE WHEN TG_OP = 'INSERT' THEN ' created'
    ELSE ' marked ' || replace(coalesce(NEW.status::text, 'no status'), '_', ' ') END;
  INSERT INTO activity_log (tenant_id, user_id, action, summary, job_id, via, outcome, event, facts)
  VALUES (NEW.tenant_id, (SELECT id FROM users WHERE id = who), 'job.milestone', what, NEW.job_id, 'app', 'done', 'job.milestone',
    jsonb_build_object('record', TG_TABLE_NAME, 'id', NEW.id, 'ref', ref, 'from', CASE WHEN TG_OP = 'UPDATE' THEN OLD.status::text END, 'to', NEW.status::text));
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- Never stop the change itself
  RETURN NEW;
END $$;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['quotes', 'reports', 'invoices', 'work_orders', 'inspections'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_milestone ON %I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%s_milestone AFTER INSERT OR UPDATE OF status ON %I FOR EACH ROW EXECUTE FUNCTION public.log_job_milestone()', t, t);
  END LOOP;
END $$;
