import type { SupabaseClient } from '@supabase/supabase-js'
import { type ActionCard, type CardStep } from '@/lib/actions/cards'
import { cardSituation } from '@/lib/actions/learning'
import { LOOKS_DONE, SAME_AS } from '@/lib/actions/recheck-rules'
import { categoryFor, JOB_CARD_KEY, priorityFor, type ExistingVerdict, type JobCard, type JobPlan } from './plan'

// Putting a job's plan on its card (tech spec §26). Each job has at most one
// live card (source 'plan', source_ref "<job id>:job"): what happened, what it
// means for the job, and every step that goes out, approved with one yes. A new
// plan rewrites it in place — the steps the planner kept stay as they were,
// drafts and all; the rest are replaced. With nothing to do, it's closed. The
// other cards open on the job that the plan says are done or now on the job's
// card are closed the way the out-of-date check closes cards (§23.17), so they
// can be put back with one click and that is learned from. The office's own
// to-dos and reminders, and cards with steps already run, are never closed:
// they get a note, once.

export type ApplyResult = { card: 'made' | 'rewritten' | 'closed' | 'kept' | 'none'; closed: number; noted: number; kept: number }

type OpenCard = ActionCard & { breaks_at?: string | null }

export const jobCardRef = (jobId: string) => `${jobId}:${JOB_CARD_KEY}`
export const isJobCard = (c: Pick<ActionCard, 'source' | 'source_ref' | 'job_id'>) => c.source === 'plan' && !!c.job_id && c.source_ref === jobCardRef(c.job_id)

/** The note a kept card gets, once */
export const planNote = (v: ExistingVerdict) =>
  v.verdict === 'done' ? `IRC's plan thinks this may be done: ${v.reason}` : `IRC's plan has this on the job's card: ${v.reason}`

const partDone = (c: ActionCard) => c.steps.some(s => s.ran_at)

async function discardDrafts(db: SupabaseClient, card: ActionCard, keep: Set<string> = new Set()): Promise<void> {
  const gone = { ...card, steps: card.steps.filter(s => !keep.has(s.id)) }
  if (!gone.steps.some(s => s.draft)) return
  const { discardStepDrafts } = await import('@/lib/actions/steps')
  await discardStepDrafts(gone, db).catch(err => console.error('[job-plan] drafts not discarded:', err))
}

/** Does what the plan said about another open card */
async function settle(db: SupabaseClient, card: OpenCard, v: ExistingVerdict, title: string | null, at: Date): Promise<'closed' | 'noted' | 'kept'> {
  if (card.status === 'generating' || card.status === 'running') return 'kept'
  // Starred, or steps already run: the office's now — only a note. The office's own to-dos and reminders
  // are closed like any other card when the plan works them into the job's card or finds them done or stale (§26.4)
  if (card.starred_by || partDone(card)) {
    const note = planNote(v)
    // Said once: a later plan saying the same again doesn't pile it up (§23.17's bug)
    if ((card.description ?? '').includes(note)) return 'kept'
    const rest = (card.description ?? '').split('\n\n').filter(p => !p.startsWith('IRC\'s plan ')).join('\n\n')
    await db.from('action_queue').update({ description: [note, rest].filter(Boolean).join('\n\n'), checked_at: at.toISOString() })
      .eq('id', card.id).in('status', ['pending', 'failed', 'scheduled'])
    return 'noted'
  }
  const outcome = v.verdict === 'done' ? `${LOOKS_DONE}${v.reason || 'what it asked for has happened'}` : `${SAME_AS}"${title ?? 'the job\'s card'}"`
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

/** The job's card as it'll read: the brief, what IRC checked or decided itself (and on what), then what only the owner can do */
export const cardText = (card: JobCard) =>
  [
    card.brief,
    card.checks?.length ? `IRC checked:\n${card.checks.map(c => `- [${c.result}] ${c.what}${c.why ? ` — ${c.why}` : ''}`).join('\n')}` : '',
    card.desk.length ? `Yours to do:\n${card.desk.map(d => `- ${d}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n') || null

export async function applyPlan(db: SupabaseClient, p: {
  tenantId: string
  job: { id: string; job_number: string }
  open: OpenCard[]
  plan: JobPlan
  card: JobCard | null
  /** New steps the planner recorded */
  steps: CardStep[]
  /** Steps on the job's card the planner kept as they are */
  kept: Set<string>
  verdicts: ExistingVerdict[]
  at: Date
  /** The card was redone at the owner's word: its steps change even when starred or part done (those run stay); stepId: only that step is replaced, in its place */
  told?: { stepId: string | null }
}): Promise<ApplyResult> {
  const { tenantId, job, open, plan, card, steps, kept, verdicts, at, told } = p
  const result: ApplyResult = { card: 'none', closed: 0, noted: 0, kept: 0 }
  const was = open.find(c => isJobCard(c) && ['pending', 'failed'].includes(c.status))

  // The other cards open on the job
  for (const v of verdicts) {
    const other = open.find(c => c.id === v.card_id)
    if (!other || other.id === was?.id) continue
    if (v.verdict === 'keep' || (v.verdict === 'covered' && !card)) { result.kept++; continue }
    const out = await settle(db, other, v, card?.title ?? null, at)
    result[out === 'closed' ? 'closed' : out === 'noted' ? 'noted' : 'kept']++
  }

  if (!card && told?.stepId && was) {
    // One step changed and the planner gave no card back: the card stays, with that step replaced
    const cardSteps = was.steps.flatMap(s => (s.id === told.stepId ? steps : [s]))
    await discardDrafts(db, was, new Set(cardSteps.map(s => s.id)))
    await db.from('action_queue').update({ steps: cardSteps, ai_steps: cardSteps, status: 'pending', error_log: null, checked_at: at.toISOString(), updated_at: at.toISOString() }).eq('id', was.id)
    result.card = 'rewritten'
  } else if (!card) {
    // Nothing for the owner now: the job's card goes, unless it's theirs now (starred, or steps run)
    if (was && !partDone(was) && !was.starred_by) {
      await db.from('action_queue').update({ status: 'no_action', outcome: `${LOOKS_DONE}nothing to do on the job right now`, error_log: null, checked_at: at.toISOString(), updated_at: at.toISOString() })
        .eq('id', was.id).in('status', ['pending', 'failed'])
      await discardDrafts(db, was)
      result.card = 'closed'
    } else if (was) {
      result.card = 'kept'
    }
  } else {
    // The type and the situation line go with the card's situation: its track record (lib/learning/stages.ts) and what a watched card shows
    const situation = { ...await cardSituation(db, tenantId, { kind: 'plan', subject: card.title, jobId: job.id, who: card.who }), type: card.situation_type, line: card.situation_line }
    const text = {
      title: card.title,
      description: cardText(card),
      reasoning: card.why_then,
      breaks_at: card.breaks_at,
      priority: priorityFor(card.breaks_at, at),
      situation,
      checked_at: at.toISOString(),
      updated_at: at.toISOString(),
    }
    if (was) {
      // Steps already run (or starred by the person): its steps stay theirs, only what it says moves on
      const theirs = !told && (partDone(was) || !!was.starred_by)
      const cardSteps = theirs ? was.steps
        : told?.stepId ? was.steps.flatMap(s => (s.id === told.stepId ? steps : [s]))
        : [...was.steps.filter(s => kept.has(s.id) || (told && s.ran_at)), ...steps]
      if (!theirs) await discardDrafts(db, was, new Set(cardSteps.map(s => s.id)))
      await db.from('action_queue').update({
        ...text,
        category: categoryFor(cardSteps.length > 0, card.desk.length > 0),
        ...(theirs ? {} : { steps: cardSteps, ai_steps: cardSteps, status: 'pending', error_log: null }),
      }).eq('id', was.id)
      result.card = 'rewritten'
    } else {
      const row = {
        ...text,
        category: categoryFor(steps.length > 0, card.desk.length > 0),
        tenant_id: tenantId,
        job_id: job.id,
        source: 'plan',
        source_ref: jobCardRef(job.id),
        rule_key: 'job_plan',
        steps,
        ai_steps: steps,
        status: 'pending',
        model: plan.model,
      }
      const { error } = await db.from('action_queue').insert(row)
      // A live card for the job that wasn't in view (made a moment ago): a fresh ref rather than lose it
      if (error) await db.from('action_queue').insert({ ...row, source_ref: `${row.source_ref}-${at.getTime().toString(36)}` })
      result.card = 'made'
    }
  }

  await db.from('jobs').update({
    plan,
    planned_at: at.toISOString(),
    plan_due_at: plan.next_look_at,
    review_note: plan.summary || null,
  }).eq('id', job.id)
  return result
}
