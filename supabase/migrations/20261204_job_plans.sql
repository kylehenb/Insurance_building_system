-- Job plans (tech spec §26, lib/plans).
--
-- One plan per job, worked out by the planner from the whole job: where it
-- stands, who has the ball, the dates in play (from the emails) and whether
-- the homeowner knows them, and the next things to do — each an action card
-- (source 'plan') with every step that goes out, the knock-on ones included.
-- The plan is made again when something happens on the job (a signal) or
-- when a time it set passes (plan_due_at). Off until the company turns it on
-- (automation_config 'job_plans' = 'on').

-- The plan as it stands, and when it was made and next needs looking at
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS plan JSONB;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS planned_at TIMESTAMPTZ;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS plan_due_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_jobs_plan_due ON jobs (plan_due_at) WHERE plan_due_at IS NOT NULL;

-- When leaving a card undone starts to cost something: the briefing's order
ALTER TABLE action_queue ADD COLUMN IF NOT EXISTS breaks_at TIMESTAMPTZ;

-- What has happened on a job since its plan was made (server only). The
-- minute cron takes a job once it has gone quiet and makes its plan again.
CREATE TABLE IF NOT EXISTS job_plan_signals (
  job_id UUID PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  tenant_id UUID NOT NULL,
  first_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The latest few: { at, kind, text }
  signals JSONB NOT NULL DEFAULT '[]'::jsonb
);
ALTER TABLE job_plan_signals ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION public.add_job_plan_signal(p_job UUID, p_tenant UUID, p_kind TEXT, p_text TEXT)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  sig JSONB := jsonb_build_object('at', now(), 'kind', p_kind, 'text', left(coalesce(p_text, ''), 200));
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
    PERFORM add_job_plan_signal(NEW.job_id, NEW.tenant_id,
      CASE WHEN NEW.type = 'email' THEN (CASE WHEN NEW.direction = 'outbound' THEN 'email_out' ELSE 'email_in' END) ELSE coalesce(NEW.type, 'note') END,
      concat_ws(': ', nullif(NEW.contact_name, ''), coalesce(nullif(NEW.subject, ''), left(coalesce(NEW.body_text, NEW.content, ''), 120))));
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
REVOKE EXECUTE ON FUNCTION public.add_job_plan_signal(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_communications_plan_signal ON communications;
CREATE TRIGGER trg_communications_plan_signal AFTER INSERT OR UPDATE OF job_id ON communications
  FOR EACH ROW EXECUTE FUNCTION public.mark_job_plan_signal();

DROP TRIGGER IF EXISTS trg_activity_plan_signal ON activity_log;
CREATE TRIGGER trg_activity_plan_signal AFTER INSERT ON activity_log
  FOR EACH ROW EXECUTE FUNCTION public.mark_job_plan_signal();
