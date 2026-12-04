import type { SupabaseClient } from '@supabase/supabase-js'
import { isPersonsOwn, type ActionCard, type CardStep } from '@/lib/actions/cards'
import { cardSituation } from '@/lib/actions/learning'
import { LOOKS_DONE, SAME_AS } from '@/lib/actions/recheck-rules'
import { categoryFor, priorityFor, type ExistingVerdict, type JobPlan, type PlanItem } from './plan'

// Putting a job's plan on its cards (tech spec §26). The plan owns the job's
// list: each thing to do is one card (source 'plan', source_ref
// "<job id>:<key>"), rewritten in place while its key stays the same, so a
// job never has two cards for one thing. What the plan says is done or now
// covered by one of its cards is closed, the same way the out-of-date check
// closes cards (§23.17), so it can be put back with one click and that is
// learned from. The office's own to-dos and reminders, and cards with steps
// already run, are never closed: they get a note, once.

export type ApplyResult = { made: number; rewritten: number; closed: number; noted: number; kept: number }

type OpenCard = ActionCard & { breaks_at?: string | null }

/** A plan card's key: the part of source_ref after the job id */
export const keyOf = (c: Pick<ActionCard, 'source' | 'source_ref'>): string | null =>
  c.source === 'plan' && c.source_ref?.includes(':') ? c.source_ref.slice(c.source_ref.indexOf(':') + 1) : null

export const planRef = (jobId: string, key: string) => `${jobId}:${key}`

/** The note a kept card gets, once */
export const planNote = (v: ExistingVerdict, coveredTitle: string | null) =>
  v.verdict === 'done' ? `IRC's plan thinks this may be done: ${v.reason}` : `IRC's plan covers this in "${coveredTitle ?? 'another card'}": ${v.reason}`

const partDone = (c: ActionCard) => c.steps.some(s => s.ran_at)

async function discardDrafts(db: SupabaseClient, card: ActionCard): Promise<void> {
  const { discardStepDrafts } = await import('@/lib/actions/steps')
  await discardStepDrafts(card, db).catch(err => console.error('[job-plan] drafts not discarded:', err))
}

/** Does what the plan said about one open card */
async function settle(db: SupabaseClient, card: OpenCard, v: ExistingVerdict, coveredTitle: string | null, at: Date): Promise<'closed' | 'noted' | 'kept'> {
  if (card.status === 'generating' || card.status === 'running') return 'kept'
  if (isPersonsOwn(card) || partDone(card)) {
    const note = planNote(v, coveredTitle)
    // Said once: a later plan saying the same again doesn't pile it up (§23.17's bug)
    if ((card.description ?? '').includes(note)) return 'kept'
    const rest = (card.description ?? '').split('\n\n').filter(p => !p.startsWith('IRC\'s plan ')).join('\n\n')
    await db.from('action_queue').update({ description: [note, rest].filter(Boolean).join('\n\n'), checked_at: at.toISOString() })
      .eq('id', card.id).in('status', ['pending', 'failed', 'scheduled'])
    return 'noted'
  }
  const outcome = v.verdict === 'done' ? `${LOOKS_DONE}${v.reason || 'what it asked for has happened'}` : `${SAME_AS}"${coveredTitle ?? 'the job plan'}"`
  const status = card.status === 'scheduled' ? 'skipped' : v.verdict === 'done' ? 'done' : 'no_action'
  const { data } = await db.from('action_queue')
    .update({ status, outcome, error_log: null, checked_at: at.toISOString(), updated_at: at.toISOString() })
    .eq('id', card.id).in('status', ['scheduled', 'queued', 'pending', 'failed']).select('id').maybeSingle()
  if (!data) return 'kept'
  await discardDrafts(db, card)
  if (card.follow_up?.kind === 'waiting_on' && v.verdict === 'done') {
    const { recordWaitEnded } = await import('@/lib/actions/waits')
    await recordWaitEnded(db, card, 'answered', null).catch(() => {})
  }
  return 'closed'
}

export async function applyPlan(db: SupabaseClient, p: {
  tenantId: string
  job: { id: string; job_number: string }
  open: OpenCard[]
  plan: JobPlan
  items: PlanItem[]
  steps: Map<string, CardStep[]>
  verdicts: ExistingVerdict[]
  at: Date
}): Promise<ApplyResult> {
  const { tenantId, job, open, plan, items, steps, verdicts, at } = p
  const result: ApplyResult = { made: 0, rewritten: 0, closed: 0, noted: 0, kept: 0 }
  const keys = new Set(items.map(i => i.key))
  const titleOf = (key: string | null) => items.find(i => i.key === key)?.title ?? null

  // The cards already open: settled first, so a rewritten card isn't closed
  for (const v of verdicts) {
    const card = open.find(c => c.id === v.card_id)
    if (!card) continue
    const key = keyOf(card)
    if (v.verdict === 'keep' || (key && keys.has(key))) { result.kept++; continue }
    const out = await settle(db, card, v, titleOf(v.covered_by), at)
    result[out === 'closed' ? 'closed' : out === 'noted' ? 'noted' : 'kept']++
  }

  // The things to do: each one card, rewritten while its key stays the same
  for (const item of items) {
    const cardSteps = steps.get(item.key) ?? []
    const situation = await cardSituation(db, tenantId, { kind: 'plan', subject: item.title, jobId: job.id, who: item.who })
    const text = {
      title: item.title,
      description: item.brief || null,
      reasoning: item.why_then,
      breaks_at: item.breaks_at,
      priority: priorityFor(item.breaks_at, at),
      category: categoryFor(item.lane),
      situation,
      checked_at: at.toISOString(),
      updated_at: at.toISOString(),
    }
    const ref = planRef(job.id, item.key)
    const was = open.find(c => c.source === 'plan' && c.source_ref === ref && ['pending', 'failed'].includes(c.status))
    if (was) {
      // Steps already run (or starred by the person): its steps stay theirs, only what it says moves on
      const keepSteps = partDone(was) || !!was.starred_by
      if (!keepSteps) await discardDrafts(db, was)
      await db.from('action_queue').update({
        ...text,
        ...(keepSteps ? {} : { steps: cardSteps, ai_steps: cardSteps, status: 'pending', error_log: null }),
      }).eq('id', was.id)
      result.rewritten++
      continue
    }
    const row = {
      ...text,
      tenant_id: tenantId,
      job_id: job.id,
      source: 'plan',
      source_ref: ref,
      rule_key: 'job_plan',
      steps: cardSteps,
      ai_steps: cardSteps,
      status: 'pending',
      model: plan.model,
    }
    const { error } = await db.from('action_queue').insert(row)
    // A live card with this key that wasn't in view (made a moment ago): a fresh key
    if (error) await db.from('action_queue').insert({ ...row, source_ref: `${ref}-${at.getTime().toString(36)}` })
    result.made++
  }

  await db.from('jobs').update({
    plan,
    planned_at: at.toISOString(),
    plan_due_at: plan.next_look_at,
    review_note: plan.summary || null,
  }).eq('id', job.id)
  return result
}
