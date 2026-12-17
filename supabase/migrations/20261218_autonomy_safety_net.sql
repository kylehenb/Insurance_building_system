-- Auto-confirm's safety net and risk bar (tech spec §24.7).
-- 1. learning_events.outcome gains 'auto': a card IRC ran by itself, kept
--    with the switches that ran it so it can be undone — never a decision
--    and never a case the AI learns from.
-- 2. learning_auto_confirm.off_reason: why a switch turned itself off (an
--    undo of something it ran), shown on Settings → What the AI has learned.
-- 3. Only action cards and their steps have a switch anything reads; offers
--    made for other features (to-dos, bookings, chases already act by
--    themselves) are taken back.

alter table public.learning_events drop constraint if exists learning_events_outcome_check;
alter table public.learning_events add constraint learning_events_outcome_check
  check (outcome = any (array['accepted', 'edited', 'skipped', 'instructed', 'observed', 'missed', 'auto']));

alter table public.learning_auto_confirm add column if not exists off_reason text;

update public.learning_auto_confirm
   set suggested_at = null
 where feature not in ('action_card', 'action_step')
   and suggested_at is not null
   and not enabled;
