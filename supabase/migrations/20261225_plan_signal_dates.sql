-- Job plan signals carry the email's own date (tech spec §26).
--
-- Filling a job's conversations from Gmail (lib/communications/fill-thread.ts)
-- records emails months old, and each was marked as having happened when it was
-- filed: the planner read them as a burst of emails just sent. A signal from an
-- email now has the date it was sent, and an old email added to the feed isn't
-- news on the job, so it doesn't bring on a look. Putting a conversation on a
-- job (job_id changed) still is, whatever its age.

-- One function with an optional date, not two that a call can't choose between
DROP FUNCTION IF EXISTS public.add_job_plan_signal(UUID, UUID, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.add_job_plan_signal(p_job UUID, p_tenant UUID, p_kind TEXT, p_text TEXT, p_at TIMESTAMPTZ DEFAULT now())
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  -- first_at and last_at stay the time it was marked: they say when the job has gone quiet
  sig JSONB := jsonb_build_object('at', least(coalesce(p_at, now()), now()), 'kind', p_kind, 'text', left(coalesce(p_text, ''), 200));
BEGIN
  INSERT INTO job_plan_signals (job_id, tenant_id, signals) VALUES (p_job, p_tenant, jsonb_build_array(sig))
  ON CONFLICT (job_id) DO UPDATE SET
    last_at = now(),
    -- The newest 12 are plenty to say what happened
    signals = (
      SELECT coalesce(jsonb_agg(e ORDER BY n), '[]'::jsonb) FROM (
        SELECT e, n FROM jsonb_array_elements(job_plan_signals.signals || jsonb_build_array(sig)) WITH ORDINALITY AS t(e, n)
        ORDER BY n DESC LIMIT 12
      ) last
    );
END $$;

CREATE OR REPLACE FUNCTION public.mark_job_plan_signal() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.job_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.job_id IS NOT DISTINCT FROM NEW.job_id THEN RETURN NEW; END IF;
  -- Only for companies that have job plans on
  IF NOT EXISTS (SELECT 1 FROM automation_config WHERE tenant_id = NEW.tenant_id AND key = 'job_plans' AND value = 'on') THEN
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'communications' THEN
    -- An old email catching up onto the feed. A week, so one held up by an
    -- outage still counts
    IF TG_OP = 'INSERT' AND NEW.type = 'email' AND NEW.created_at < now() - interval '7 days' THEN RETURN NEW; END IF;
    PERFORM add_job_plan_signal(NEW.job_id, NEW.tenant_id,
      CASE WHEN NEW.type = 'email' THEN (CASE WHEN NEW.direction = 'outbound' THEN 'email_out' ELSE 'email_in' END) ELSE coalesce(NEW.type, 'note') END,
      concat_ws(': ', nullif(NEW.contact_name, ''), coalesce(nullif(NEW.subject, ''), left(coalesce(NEW.body_text, NEW.content, ''), 120))),
      CASE WHEN NEW.type = 'email' THEN NEW.created_at ELSE now() END);
  ELSE
    -- activity_log: things done on the job. Not the ones whose record is a
    -- feed row already (the email, the note), nor what didn't happen
    IF NEW.action IN ('actions.review', 'mail.send', 'send.replies', 'jobs.notes', 'approval.decide') OR NEW.outcome <> 'done' THEN
      RETURN NEW;
    END IF;
    PERFORM add_job_plan_signal(NEW.job_id, NEW.tenant_id, 'done', coalesce(NEW.summary, NEW.action));
  END IF;
  RETURN NEW;
END $$;

-- Server only (the service role): not callable from the browser
REVOKE EXECUTE ON FUNCTION public.add_job_plan_signal(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_job_plan_signal(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ) TO service_role;
