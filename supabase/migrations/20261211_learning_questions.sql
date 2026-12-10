-- Phase 2 of the self-improving office (docs/self-improving-office-plan.md;
-- tech spec §24.9): what the owner says is passed on by Claude (pass_on, or
-- owner_said on a tool) and sorted by IRC.

-- A lesson IRC decided on itself from something passed on, at low stakes:
-- it works at once, and later cases (or the owner's answer) confirm or drop it
ALTER TABLE public.learning_lessons ADD COLUMN IF NOT EXISTS provisional BOOLEAN NOT NULL DEFAULT false;

-- What IRC wasn't sure about: asked straight away when it matters now, or in
-- the next briefing when it can wait
CREATE TABLE IF NOT EXISTS public.learning_questions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  user_id UUID,
  question TEXT NOT NULL,
  -- What was said that raised it, who or what it was about, what was going on
  said TEXT,
  about TEXT,
  during TEXT,
  stakes TEXT NOT NULL DEFAULT 'low' CHECK (stakes IN ('high', 'low')),
  -- now: asked in the conversation; briefing: held for the next briefing
  ask TEXT NOT NULL DEFAULT 'briefing' CHECK (ask IN ('now', 'briefing')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'dropped')),
  -- Takeaways held until the answer (asked now), and lessons saved provisionally meanwhile
  pending JSONB NOT NULL DEFAULT '[]',
  lesson_ids UUID[] NOT NULL DEFAULT '{}',
  asked_at TIMESTAMPTZ,
  answer TEXT,
  answered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS learning_questions_open_idx ON public.learning_questions (tenant_id, status, created_at DESC);

ALTER TABLE public.learning_questions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.learning_questions FROM anon, authenticated;
