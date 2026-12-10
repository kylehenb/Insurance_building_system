-- Phase 3 of the self-improving office (docs/self-improving-office-plan.md;
-- tech spec §24.10): learning from everything the office does, not just
-- action cards.
--   observed: something the office did by hand or by voice (feature office_action)
--   missed:   the office did something on a job its card didn't suggest (feature action_card)
-- Neither is a decision on a proposal: auto-confirm and accuracy don't count them.
ALTER TABLE public.learning_events DROP CONSTRAINT IF EXISTS learning_events_outcome_check;
ALTER TABLE public.learning_events ADD CONSTRAINT learning_events_outcome_check
  CHECK (outcome IN ('accepted', 'edited', 'skipped', 'instructed', 'observed', 'missed'));
