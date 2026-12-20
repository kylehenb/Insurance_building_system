-- Watch → try → on its own (tech spec §24.12, docs/watch-try-alone-plan.md).
-- Server only: RLS on, no browser policies (like the learning tables).

-- Each type of situation's stage for a company: watch (no row), supervised or alone
CREATE TABLE IF NOT EXISTS card_stages (
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  situation_type TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT 'watch' CHECK (stage IN ('watch', 'supervised', 'alone')),
  -- IRC asked the owner to move it up (offered_stage), or the owner said not yet
  offered_at TIMESTAMPTZ,
  offered_stage TEXT CHECK (offered_stage IN ('supervised', 'alone')),
  declined_at TIMESTAMPTZ,
  changed_at TIMESTAMPTZ,
  changed_by UUID,
  note TEXT,
  PRIMARY KEY (tenant_id, situation_type)
);
ALTER TABLE card_stages ENABLE ROW LEVEL SECURITY;

-- IRC's guess on a job's card, and how right it was: watching (the private
-- guess, frozen when the office first acted on the job, graded once the job
-- went quiet) or supervised (the prepared card, graded by what the office did with it)
CREATE TABLE IF NOT EXISTS card_guesses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  job_id UUID REFERENCES jobs(id) ON DELETE CASCADE,
  card_id UUID,
  situation_type TEXT NOT NULL DEFAULT 'other',
  stage TEXT NOT NULL DEFAULT 'watch',
  situation_line TEXT,
  title TEXT,
  -- The card's situation (sender, insurer, stage, type…): what makes cases alike
  situation JSONB NOT NULL DEFAULT '{}'::jsonb,
  steps JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The owner looked at the guess before acting
  seen BOOLEAN NOT NULL DEFAULT false,
  taken_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_action_at TIMESTAMPTZ,
  grade TEXT CHECK (grade IN ('right', 'close', 'wrong')),
  grade_reason TEXT,
  graded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_card_guesses_open ON card_guesses (tenant_id, job_id) WHERE graded_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_card_guesses_type ON card_guesses (tenant_id, situation_type, graded_at DESC);
ALTER TABLE card_guesses ENABLE ROW LEVEL SECURITY;
