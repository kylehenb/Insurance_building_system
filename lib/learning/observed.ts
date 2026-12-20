import type { SupabaseClient } from '@supabase/supabase-js'
import type { ActionCard, CardStep } from '@/lib/actions/cards'
import { CARD_COLUMNS } from '@/lib/actions/cards'
import { cardStepKind, recordCardDecision } from '@/lib/actions/learning'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { recordLearning } from './events'

// Learning from everything the office does (tech spec §24.10; plan Phase 3).
// When the office does something on a job by hand in the app or by voice —
// not as a card's step, which the card already learns from — it's kept as an
// observed action (feature office_action, no AI), and the job's open cards
// compare themselves with it straight away, before the job's card is
// rewritten:
// - the card had that step: it's marked done, and it counts as the step
//   being right (auto-confirm by step type, §24.7) — only if the card was
//   there before the action;
// - the card had a step the office did another way (an email to the same
//   person by another route): the step is set aside as done another way,
//   which doesn't count against it;
// - the job's card didn't suggest it at all: a miss, which the nightly
//   review learns from.
// A card left with nothing to do is closed. Midcity's jobs are left out.

/** The learning feature observed actions are kept under */
export const OBSERVED_FEATURE = 'office_action'

/** Office actions worth learning from: the workflow, not looking things up or tidying the list */
export const OBSERVED_EVENTS = [
  'approve_quote', 'update_quote', 'create_quote', 'edit_quote_items',
  'create_report', 'update_report',
  'create_work_order', 'create_work_orders_from_quote', 'update_work_order', 'edit_work_order_items', 'send_work_order',
  'send_for_signature', 'resend_signing_request', 'set_job_excess_decision',
  'create_invoice', 'update_invoice', 'edit_invoice_items', 'void_invoice',
  'send_documents', 'send_inspection_package', 'send_email', 'reply_to_email',
  'book_inspection', 'book_trade_visit', 'add_job_appointment',
  'add_todo', 'set_follow_up', 'change_follow_up', 'add_job_note',
  'lodge_order', 'update_insurer_order', 'link_order_to_job', 'create_order_from_email',
  'update_job_details', 'update_job_contact', 'close_job', 'reopen_job', 'job.stage',
] as const

/** Those a job's card could have been expected to suggest: not doing them on the card is a miss */
export const MISSABLE_EVENTS = new Set<string>([
  'approve_quote', 'update_quote', 'send_work_order', 'send_for_signature', 'resend_signing_request', 'set_job_excess_decision',
  'create_invoice', 'send_documents', 'send_inspection_package', 'send_email', 'reply_to_email',
  'book_inspection', 'book_trade_visit', 'lodge_order', 'close_job', 'set_follow_up', 'create_work_orders_from_quote',
])

/** Ways of getting something to someone: one can stand in for another */
const SENDS = new Set(['send_email', 'reply_to_email', 'send_documents', 'send_work_order', 'send_for_signature', 'resend_signing_request', 'send_inspection_package'])

/** Plain words for an event, for the manual and the review */
export const EVENT_LABELS: Record<string, string> = {
  approve_quote: 'quote approved', update_quote: 'quote status changed', create_quote: 'quote created', edit_quote_items: 'quote lines edited',
  create_report: 'report created', update_report: 'report updated',
  create_work_order: 'work order created', create_work_orders_from_quote: 'work orders made from the quote', update_work_order: 'work order updated', edit_work_order_items: 'work order lines edited', send_work_order: 'work order sent to the trade',
  send_for_signature: 'sent for signature', resend_signing_request: 'signing request re-sent', set_job_excess_decision: 'excess decided',
  create_invoice: 'invoice created', update_invoice: 'invoice updated', edit_invoice_items: 'invoice lines edited', void_invoice: 'invoice voided',
  send_documents: 'documents sent', send_inspection_package: 'inspection package sent', send_email: 'email sent', reply_to_email: 'email replied to',
  book_inspection: 'inspection booked', book_trade_visit: 'trade visit booked', add_job_appointment: 'appointment added',
  add_todo: 'to-do added', set_follow_up: 'follow-up set', change_follow_up: 'follow-up changed', add_job_note: 'job note added',
  lodge_order: 'order lodged', update_insurer_order: 'order updated', link_order_to_job: 'order linked to a job', create_order_from_email: 'order made from an email',
  update_job_details: 'job details changed', update_job_contact: 'job contact changed', close_job: 'job closed', reopen_job: 'job reopened', 'job.stage': 'job stage changed by hand',
  'job.phase': 'job moved phase', 'invoice.paid': 'invoice paid',
}
export const eventLabel = (e: string) => EVENT_LABELS[e] ?? e.replace(/[._]/g, ' ')

export type ObservedAction = {
  tenantId: string
  userId: string | null
  jobId: string | null
  event: string | null
  via: string
  outcome?: string | null
  summary: string
  facts?: Record<string, unknown> | null
  trigger?: { kind: string; ref?: string | null } | null
  at?: Date
}

/** Should this activity entry be learned from? (cheap: no database) */
export function isObserved(a: Pick<ObservedAction, 'event' | 'via' | 'outcome' | 'userId' | 'jobId' | 'trigger'>): boolean {
  return !!a.event && !!a.jobId && !!a.userId && (a.via === 'app' || a.via === 'voice')
    && (a.outcome ?? 'done') === 'done' && a.trigger?.kind !== 'card'
    && (OBSERVED_EVENTS as readonly string[]).includes(a.event)
}

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi
/** Email addresses anywhere in a value */
export const emailsIn = (v: unknown): Set<string> => new Set((JSON.stringify(v ?? '').match(EMAIL) ?? []).map(e => e.toLowerCase()))
const overlaps = (a: Set<string>, b: Set<string>) => [...a].some(x => b.has(x))

const open = (s: CardStep) => !s.ran_at && s.status !== 'skipped' && s.status !== 'done' && s.status !== 'waiting'

/** How a card's step compares with what the office did */
export function matchStep(step: CardStep, event: string, facts: Record<string, unknown> | null | undefined): 'same' | 'another_way' | null {
  const done = emailsIn(facts)
  const planned = emailsIn(step.args)
  // The same person when both say who it's to; when either doesn't, the same tool on the job will do
  const samePerson = !done.size || !planned.size || overlaps(done, planned)
  if (step.tool === event) return samePerson ? 'same' : null
  if (SENDS.has(step.tool) && SENDS.has(event) && done.size && planned.size && overlaps(done, planned)) return 'another_way'
  return null
}

export type ObserveResult = { recorded: boolean; matched: { cardId: string; stepId: string; how: 'same' | 'another_way' }[]; missed: string | null; closed: string[] }

/** Learns from one thing the office did. Never throws */
export async function observeAction(db: SupabaseClient, a: ObservedAction): Promise<ObserveResult> {
  const out: ObserveResult = { recorded: false, matched: [], missed: null, closed: [] }
  if (!isObserved(a)) return out
  const event = a.event!
  const at = a.at ?? new Date()
  try {
    const { data: job } = await db.from('jobs').select('id, job_number, insurer, phase').eq('tenant_id', a.tenantId).eq('id', a.jobId!).maybeSingle()
    const j = job as { id: string; job_number: string | null; insurer: string | null; phase: string | null } | null
    if (!j || j.insurer === FIELD_APP_INSURER) return out
    const facts = a.facts ?? {}
    const ownerSaid = typeof facts.owner_said === 'string' ? facts.owner_said : undefined
    const to = [...emailsIn(facts)].slice(0, 5).join(', ') || null

    await recordLearning(db, {
      tenantId: a.tenantId, feature: OBSERVED_FEATURE, sourceTable: 'jobs', sourceId: j.id, kind: event, outcome: 'observed', userId: a.userId,
      situation: { event, stage: j.phase, insurer: j.insurer, via: a.via, to, trigger: a.trigger?.kind ?? null, job_number: j.job_number },
      situationText: `${eventLabel(event)} on ${j.job_number ?? 'a job'} (${a.via === 'voice' ? 'by voice' : 'in the app'}): ${a.summary}`,
      final: { event, facts }, instruction: ownerSaid,
    })
    out.recorded = true

    // IRC's private guess on a watched job card, frozen before the card compares itself with this (lib/learning/guesses.ts)
    const { snapshotGuess } = await import('./guesses')
    await snapshotGuess(db, { tenantId: a.tenantId, jobId: j.id, at })

    // The job's open cards, made before this was done
    const { data: cardRows } = await db.from('action_queue').select(CARD_COLUMNS)
      .eq('tenant_id', a.tenantId).eq('job_id', j.id).in('status', ['pending', 'failed'])
    const cards = ((cardRows ?? []) as ActionCard[]).filter(c => c.created_at < at.toISOString() && Array.isArray(c.steps))

    let anyMatch = false
    for (const card of cards) {
      let changed = false
      const steps = card.steps.map(s => {
        if (!open(s)) return s
        const how = matchStep(s, event, facts)
        if (!how) return s
        // One action stands for one step on a card
        if (out.matched.some(m => m.cardId === card.id)) return s
        out.matched.push({ cardId: card.id, stepId: s.id, how })
        changed = true
        return how === 'same'
          ? { ...s, status: 'done' as const, ran_at: at.toISOString(), result: `Done by the office ${a.via === 'voice' ? 'by voice' : 'in the app'} before the card was confirmed` }
          : { ...s, status: 'skipped' as const, result: `Done another way: ${a.summary}` }
      })
      if (!changed) continue
      anyMatch = true
      const m = out.matched.find(x => x.cardId === card.id)!
      // The same step, done by hand: it was right — counted like a confirmed step
      if (m.how === 'same' && card.ai_steps?.some(p => p.id === m.stepId)) {
        const p = card.ai_steps.find(x => x.id === m.stepId)!
        await recordLearning(db, {
          tenantId: a.tenantId, feature: 'action_step', sourceTable: 'action_queue', sourceId: card.id, situation: card.situation ?? {},
          situationText: p.summary, outcome: 'accepted', kind: await cardStepKind(db, card, p), userId: a.userId, changes: ['Done by the office outside the card'],
        })
      }
      const left = steps.filter(open)
      const finished = !left.length
      const update: Record<string, unknown> = { steps, updated_at: at.toISOString() }
      if (finished) {
        const another = steps.some(s => s.status === 'skipped' && s.result?.startsWith('Done another way'))
        update.status = 'done'
        update.outcome = another ? 'Done another way by the office' : 'Done by the office outside the card'
      }
      const { data: saved } = await db.from('action_queue').update(update).eq('tenant_id', a.tenantId).eq('id', card.id).in('status', ['pending', 'failed']).select('id').maybeSingle()
      if (!saved || !finished) continue
      out.closed.push(card.id)
      // Done as proposed: the card was right. Done another way says nothing against it, so isn't recorded
      if (!steps.some(s => s.status === 'skipped' && s.result?.startsWith('Done another way'))) {
        await recordCardDecision(db, { ...card, steps }, a.userId, 'confirmed', undefined, { steps: false })
      }
    }

    // The job's own card didn't have it: a miss, for the nightly review
    const jobCard = cards.find(c => c.source === 'plan' && c.source_ref === `${j.id}:job`)
    if (!anyMatch && jobCard && MISSABLE_EVENTS.has(event)) {
      await recordLearning(db, {
        tenantId: a.tenantId, feature: 'action_card', sourceTable: 'action_queue', sourceId: jobCard.id, kind: jobCard.category, userId: a.userId,
        situation: jobCard.situation ?? {}, situationText: `${jobCard.title} — the job's card`,
        proposed: jobCard.steps.map(s => ({ tool: s.tool, summary: s.summary })), final: [{ tool: event, summary: a.summary }],
        changes: [`MISSED: the office ${eventLabel(event)} (${a.summary}) ${a.via === 'voice' ? 'by voice' : 'in the app'}; the job's card didn't suggest it`],
        outcome: 'missed', instruction: ownerSaid,
      })
      out.missed = jobCard.id
    }
    return out
  } catch (err) {
    const { logError } = await import('@/lib/health/errors')
    await logError('learning-observe', err, { tenantId: a.tenantId, jobId: a.jobId, detail: { event } })
    return out
  }
}
