-- Stalled jobs (tech spec §26.2, lib/plans/stalled.ts): when a job sitting on
-- one of the office's steps with nothing open on it was last handed to the
-- job planner, so it's handed over at most once a week.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS stall_nudged_at TIMESTAMPTZ;
