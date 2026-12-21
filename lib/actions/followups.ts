import type { SupabaseClient } from '@supabase/supabase-js'
import { spokenDue } from './followup-dates'
export { chaseDue, followUpDay, followUpPresets, nextWorkingDay, parseFollowUpWhen, spokenDue, workingDaysBetween } from './followup-dates'
import { CardError, CARD_COLUMNS, PRIORITY, type ActionCard, type CardCategory, type FollowUp, type TodoMode, type WaitingOn } from './cards'

// Follow-ups (tech spec §23.11): "remind me in a week to chase the roofer".
// One is an action card with a date: it waits (status scheduled) until
// due_at, then the minute cron queues it (releaseDueFollowUps) and the AI
// drafts the next steps from where the job stands then — a chase email for
// the office to send, a note — like any other card. Nothing goes out by
// itself. Set from a card or the job page (Remind me), by voice or chat
// (set_follow_up), or as a step the AI suggests on a card.
//
// A to-do (kind 'todo') is one a person adds for anything — "call the
// insured on IRC1035 Thursday", someone rang, an idea — now or on a day:
// remind puts it on the list in their words with no AI; do has the AI draft
// the steps that do it when it comes up. Either way it stays until they
// clear it (add_todo, + To-do).
// The date helpers live in followup-dates.ts, which the browser can import.

const MAX_NOTE = 2000
const MAX_WHO = 200

export type NewFollowUp = {
  jobId: string | null
  note: string
  who?: string | null
  dueAt: string
  /** The conversation it's about (the card it was set from, or one named by voice) */
  threadId?: string | null
  /** The card it was set from */
  fromCardId?: string | null
  /** Take that card off the list until then (it's dealt with for now) */
  clearCard?: boolean
  /** Set by IRC from an email the office sent (lib/actions/waiting-on.ts) */
  waiting?: WaitingOn
  /** A check IRC planned reviewing the job (lib/jobs/review.ts): why, in a line */
  watch?: { why: string }
  /** What sort of check, when it isn't the review's (the lapse safety net's: lapse_warning, lapse_blocked) */
  ruleKey?: string
  urgent?: boolean
  /** A to-do a person added: dueAt may be empty (now) */
  todo?: { mode: TodoMode; category?: CardCategory }
  /** A to-do IRC made from the office's own promise in a sent email (lib/actions/promises.ts) */
  promise?: { evidence: string | null; message_id: string }
}

/** A follow-up's title: what it's for, and with whom */
export function followUpTitle(f: Pick<FollowUp, 'note' | 'who' | 'waiting'> & { kind?: FollowUp['kind'] }): string {
  if (f.waiting) return `Waiting on ${f.waiting.name}: ${clip(f.waiting.asked, 80)}`
  if (f.kind === 'watch') return `Check: ${clip(f.note.split('\n')[0], 90)}`
  if (f.kind === 'todo') return clip(f.note.split('\n')[0], 120)
  return `Follow up${f.who ? ` with ${f.who}` : ''}: ${clip(f.note.split('\n')[0], 80)}`
}

/** A to-do's rule_key: a reminder comes onto the list as it is (releaseDueFollowUps) */
export const TODO_RULE: Record<TodoMode, string> = { remind: 'todo_remind', do: 'todo_do' }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const now = () => new Date().toISOString()

export async function createFollowUp(db: SupabaseClient, tenantId: string, userId: string | null, input: NewFollowUp): Promise<ActionCard> {
  const note = input.note.trim().slice(0, MAX_NOTE)
  if (!note) throw new CardError(input.todo ? 'What\'s the to-do?' : 'What should the follow-up be?')
  // A to-do with no date, or one already passed (earlier today), is on the list now
  const due = input.todo && !input.dueAt ? new Date() : new Date(input.dueAt)
  if (Number.isNaN(due.getTime())) throw new CardError('When should it be? Give a date.')
  const now_ = !!input.todo && due.getTime() < Date.now() + 60_000
  if (!input.todo && due.getTime() < Date.now() + 60_000) throw new CardError('Choose a time in the future')
  if (input.jobId) {
    const { data: job } = await db.from('jobs').select('id').eq('tenant_id', tenantId).eq('id', input.jobId).maybeSingle()
    if (!job) throw new CardError('Job not found', 404)
  }
  let threadId = input.threadId && /^[0-9a-f]+$/i.test(input.threadId) ? input.threadId : null
  const who = input.who?.trim().slice(0, MAX_WHO) || null
  // Set by a person for something IRC is already waiting on — "Remind me
  // Thursday" on a due chase, or the card's Remind me step as its email went:
  // it takes over that wait (a reply still closes it), and the date they
  // picked is learned from (lib/actions/waits.ts)
  const { waitToReplace } = await import('./waits')
  const replaces = input.waiting || input.watch || input.todo ? null : await waitToReplace(db, tenantId, { fromCardId: input.fromCardId, threadId, jobId: input.jobId, who, note })
  const waiting = input.waiting ?? replaces?.follow_up?.waiting
  if (replaces) threadId ??= replaces.follow_up?.thread_id ?? null
  const followUp: FollowUp = {
    note, who, thread_id: threadId, from_card_id: input.fromCardId ?? null, created_by: userId,
    ...(waiting ? { kind: 'waiting_on' as const, waiting } : {}),
    ...(input.watch ? { kind: 'watch' as const, watch: { why: input.watch.why, planned_at: now() } } : {}),
    ...(input.todo ? { kind: 'todo' as const, todo: { mode: input.todo.mode } } : {}),
    ...(input.promise ? { promise: input.promise } : {}),
  }
  // A to-do for now: a reminder is on the list as it is; one to do is read by the AI first
  const status = now_ ? (input.todo!.mode === 'remind' ? 'pending' : 'queued') : 'scheduled'

  const { data, error } = await db.from('action_queue').insert({
    tenant_id: tenantId,
    job_id: input.jobId,
    source: 'followup',
    rule_key: waiting ? 'waiting_on' : input.watch ? input.ruleKey ?? 'job_watch' : input.todo ? TODO_RULE[input.todo.mode] : 'followup',
    // A person's follow-up keeps their words as its title
    title: followUpTitle(input.waiting || input.watch || input.todo ? followUp : { note, who }),
    // A to-do that's all in its title doesn't say it twice
    description: input.todo && followUpTitle(followUp) === note ? null : note,
    status,
    priority: input.urgent ? PRIORITY.high : PRIORITY.normal,
    category: input.todo?.category ?? 'other',
    due_at: due.toISOString(),
    follow_up: followUp,
  }).select(CARD_COLUMNS).single()
  if (error) throw new Error(error.message)

  // Dealt with for now: the card comes off the list until the follow-up
  if (input.fromCardId && input.clearCard) {
    await db.from('action_queue')
      .update({ status: 'done', outcome: `Follow-up set for ${spokenDue(due.toISOString())}`, confirmed_by: userId, confirmed_at: now(), updated_at: now() })
      .eq('tenant_id', tenantId).eq('id', input.fromCardId).in('status', ['pending', 'failed', 'queued'])
  }
  const card = data as ActionCard
  if (replaces) {
    // One reminder, not two: the automatic one gives way
    if (replaces.status === 'scheduled') {
      await db.from('action_queue')
        .update({ status: 'skipped', outcome: `Replaced by a follow-up you set for ${spokenDue(due.toISOString())}`, updated_at: now() })
        .eq('id', replaces.id).eq('status', 'scheduled')
    }
    const { recordWaitMoved } = await import('./waits')
    const wasDue = replaces.due_at ?? replaces.follow_up?.waiting?.ai_due_at
    if (wasDue && wasDue !== card.due_at) await recordWaitMoved(db, card, wasDue, userId)
  }
  return card
}

/**
 * Moves a waiting follow-up, or changes what it says. A waiting-on
 * follow-up moved by a person is learned from (lib/actions/waiting-on.ts).
 */
export async function updateFollowUp(
  db: SupabaseClient, tenantId: string, id: string,
  changes: { dueAt?: string; note?: string; who?: string | null },
  /** Who changed it */
  userId: string | null = null,
): Promise<ActionCard> {
  const patch: Record<string, unknown> = {}
  if (changes.dueAt !== undefined) {
    const due = new Date(changes.dueAt)
    if (Number.isNaN(due.getTime()) || due.getTime() < Date.now() + 60_000) throw new CardError('Choose a time in the future')
    patch.due_at = due.toISOString()
  }
  const { data: row } = await db.from('action_queue').select(CARD_COLUMNS)
    .eq('tenant_id', tenantId).eq('id', id).eq('source', 'followup').maybeSingle()
  const current = row as ActionCard | null
  if (!current) throw new CardError('Follow-up not found', 404)
  if (current.status !== 'scheduled') throw new CardError('That follow-up is already on the list', 409)
  if (changes.note !== undefined || changes.who !== undefined) {
    const note = (changes.note ?? current.follow_up?.note ?? '').trim().slice(0, MAX_NOTE)
    if (!note) throw new CardError('What should the follow-up be?')
    const who = changes.who === undefined ? current.follow_up?.who ?? null : changes.who?.trim().slice(0, MAX_WHO) || null
    patch.follow_up = { ...current.follow_up, note, who }
    patch.description = note
    patch.title = followUpTitle({ note, who, waiting: current.follow_up?.waiting, kind: current.follow_up?.kind })
  }
  if (!Object.keys(patch).length) throw new CardError('Nothing to change')
  const wasDue = current.due_at
  const { data, error } = await db.from('action_queue').update({ ...patch, updated_at: now() })
    .eq('id', id).eq('status', 'scheduled').select(CARD_COLUMNS).single()
  if (error) throw new Error(error.message)
  const card = data as ActionCard
  if (patch.due_at && wasDue && patch.due_at !== wasDue && card.follow_up?.kind === 'waiting_on') {
    const { recordWaitMoved } = await import('./waits')
    await recordWaitMoved(db, card, wasDue, userId)
  }
  return card
}

export async function cancelFollowUp(db: SupabaseClient, tenantId: string, id: string, userId: string): Promise<boolean> {
  const { data } = await db.from('action_queue')
    .update({ status: 'skipped', outcome: 'Follow-up cancelled', confirmed_by: userId, confirmed_at: now(), updated_at: now() })
    .eq('tenant_id', tenantId).eq('id', id).eq('source', 'followup').eq('status', 'scheduled')
    .select(CARD_COLUMNS).maybeSingle()
  const card = data as ActionCard | null
  // Not needed after all: learned from
  if (card?.follow_up?.kind === 'waiting_on') {
    const { recordWaitEnded } = await import('./waits')
    await recordWaitEnded(db, card, 'cancelled', userId)
  }
  return !!card
}

/** Follow-ups now due go on the list: queued for the AI to draft their steps (the minute cron) */
export async function releaseDueFollowUps(db: SupabaseClient, at = new Date()): Promise<number> {
  // A to-do reminder needs no AI: it's on the list in the person's words
  const { data: reminders } = await db.from('action_queue')
    .update({ status: 'pending', checked_at: at.toISOString(), updated_at: at.toISOString() })
    .eq('status', 'scheduled').eq('rule_key', TODO_RULE.remind).lte('due_at', at.toISOString())
    .select('id')
  const { data } = await db.from('action_queue')
    .update({ status: 'queued', attempts: 0, updated_at: at.toISOString() })
    .eq('status', 'scheduled').lte('due_at', at.toISOString())
    .select('id')
  return ((data as { id: string }[] | null) ?? []).length + ((reminders as { id: string }[] | null) ?? []).length
}
