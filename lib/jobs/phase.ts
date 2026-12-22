import type { SupabaseClient } from '@supabase/supabase-js'

// Job phases (tech spec §23.15 "Job phases", migrations 20261123_job_phases.sql,
// 20261202_job_phase_split.sql): the phases the office thinks in, and the next
// step inside each, worked out from the job's records — never set by hand
// except closing.
//
//   awaiting_attendance book the inspection → attend (until the field app is submitted)
//   assessment          (Report & quote) write the report and quote → submit
//   awaiting_decision   sent, waiting on the insurer
//   awaiting_signature  send for signature → waiting on signed documents (and the excess) → confirm
//   in_repair           book trades → works under way → the homeowner's OK and clearance certificate
//   invoicing           trade invoices in → invoice the insurer
//   finished            nothing left to do: every invoice sent, only payment to be recorded
//   closed              complete / declined / cancelled / no decision
//
// On hold is a flag on top (jobs.override_stage 'on_hold'), not a phase.
// Report-only jobs (a make safe, a roof report, no quote) go assessment →
// invoicing → finished → closed. A job closes only when every invoice on it is
// paid. The office reconciles the bank every few months, so a finished job can
// sit unpaid for a long while with nothing wrong. The safety net (lapse.ts)
// finishes or closes a job the insurer never decides on.
//
// Phase changes are cheap and certain: a database trigger flags the job when
// anything it's worked out from changes (quotes, reports, inspections,
// invoices, work order visits, sign-off, completion) and the minute cron works
// the flagged ones out again (recomputeStalePhases).

import { CLOSED_LABELS, STEP_LABELS, describePhase, phaseLabel, type ClosedReason, type Phase, type PhaseStep } from './phase-labels'

// The names and labels live in phase-labels.ts so browser pages can use them
export { CLOSED_LABELS, DONE_PHASES, PHASES, STEP_LABELS, describePhase, isDonePhase, phaseLabel } from './phase-labels'
export type { ClosedReason, Phase, PhaseStep } from './phase-labels'

/** Invoices for an assessment's own work (the report fees), as against the repair */
const FEE_TYPES = new Set(['assessment', 'make_safe', 'roof', 'leak_detection'])
/** The homeowner's excess: owed, but not the insurer's invoice for the works */
const EXCESS = 'excess'
/**
 * Invoices for the repair works themselves — one of these means the works have
 * been invoiced. A custom invoice counts only beside one of them: on its own
 * it's usually a make safe or other fee raised before the claim was approved.
 */
const WORKS_TYPES = new Set(['repair', 'quoted_amounts', 'variations', 'standard'])
/**
 * Works invoiced before this were finished before the clearance certificate
 * counted (it was rarely recorded), so they don't wait for one.
 */
export const TCC_COUNTS_FROM = '2026-12-22T00:00:00Z'
/** A work order not sent to anyone: often work not needed, or done in-house, so never outstanding by itself */
const NOT_SENT = 'pending'
/** A signing request the homeowner still has */
const SIGNING_OUT = new Set(['sent', 'viewed'])

export type PhaseContext = {
  job: {
    override_stage: string | null
    homeowner_signoff_sent_at: string | null
    homeowner_signoff_received_at: string | null
    completion_approved_at: string | null
    lapsed_at: string | null
    closed_by_hand: string | null
  }
  /** Active quote versions: status */
  quotes: { status: string | null }[]
  reports: { report_type: string; status: string | null; deleted_at?: string | null }[]
  inspections: { status: string | null; form_submitted_at: string | null }[]
  visits: { status: string | null; work_order_id?: string | null }[]
  invoices: { direction: string | null; invoice_type: string | null; status: string | null; created_at?: string | null }[]
  /** Work orders, for work sent out after the works were invoiced (a variation) */
  workOrders?: { id: string; status: string | null; created_at: string | null }[]
  /** Signing requests (contract / scope of works sent for e-signature) */
  signing?: { status: string | null; stage_confirmed_at: string | null }[]
  /** A calendar appointment is linked to the job (it's booked) */
  hasAppointment: boolean
}

export type PhaseResult = { phase: Phase; step: PhaseStep | null; closedReason: ClosedReason | null }

const result = (phase: Phase, step: PhaseStep | null = null, closedReason: ClosedReason | null = null): PhaseResult => ({ phase, step, closedReason })

/** No repair to do, just the report fee: send its invoice, then finished until it's paid */
const feeOwed = (unpaid: { status: string | null }[]): PhaseResult =>
  unpaid.some(i => i.status === 'draft') ? result('invoicing', 'invoice_fee') : result('finished', 'awaiting_payment')

const isApproved = (ctx: PhaseContext) => ctx.quotes.some(q => q.status === 'approved' || q.status === 'partially_approved')

/** Lapsed as no decision, and still: the quote is with the insurer and no approval has come since */
export const lapseHolds = (ctx: PhaseContext) =>
  !!ctx.job.lapsed_at && !isApproved(ctx) && ctx.quotes.some(q => q.status === 'sent')

/**
 * Work sent to a trade after both the last works invoice and the clearance
 * certificate, and neither done nor invoiced by them: a variation still to do.
 * Work orders sent before are taken as done — they are rarely marked complete.
 */
function workSentSince(ctx: PhaseContext, since: number): boolean {
  return (ctx.workOrders ?? []).some(w => {
    if (!w.created_at || Date.parse(w.created_at) <= since) return false
    if (!w.status || [NOT_SENT, 'invoice_received', 'complete', 'completed', 'cancelled'].includes(w.status)) return false
    const visits = ctx.visits.filter(v => v.work_order_id === w.id)
    return !(visits.length && visits.every(v => v.status === 'complete'))
  })
}

/** The job's phase and next step, from its records */
export function computePhase(ctx: PhaseContext): PhaseResult {
  const { job } = ctx
  if (job.override_stage === 'cancelled') return result('closed', null, 'cancelled')

  const ours = ctx.invoices.filter(i => i.direction !== 'inbound' && i.status !== 'voided')
  const unpaid = ours.filter(i => i.status !== 'paid')
  const allPaid = ours.length > 0 && unpaid.length === 0
  const worksProper = ours.filter(i => WORKS_TYPES.has(i.invoice_type ?? ''))
  const works = worksProper.length ? ours.filter(i => !FEE_TYPES.has(i.invoice_type ?? '') && i.invoice_type !== EXCESS) : []
  const tradeInvoices = ctx.invoices.filter(i => i.direction === 'inbound' && i.status !== 'voided')

  const statuses = new Set(ctx.quotes.map(q => q.status ?? ''))
  const approved = isApproved(ctx)
  const sent = statuses.has('sent')
  const declined = !approved && !sent && statuses.has('rejected')

  // Closed by hand (the clean-up, or the office) — unless an approval came since
  if (job.closed_by_hand && !(approved && job.closed_by_hand === 'no_decision')) {
    return result('closed', null, job.closed_by_hand as ClosedReason)
  }

  if (approved) {
    const visitsDone = ctx.visits.length > 0 && ctx.visits.every(v => v.status === 'complete')
    const worksDone = !!job.completion_approved_at || visitsDone || works.length > 0
    if (!worksDone) {
      const started = ctx.visits.some(v => v.status && v.status !== 'unscheduled')
      if (!started && !job.homeowner_signoff_received_at) {
        const signing = ctx.signing ?? []
        if (signing.some(s => s.status === 'signed' && !s.stage_confirmed_at)) return result('awaiting_signature', 'confirm_signature')
        if (job.homeowner_signoff_sent_at || signing.some(s => SIGNING_OUT.has(s.status ?? ''))) {
          const excessOwed = unpaid.some(i => i.invoice_type === EXCESS)
          return result('awaiting_signature', excessOwed ? 'awaiting_signature_excess' : 'awaiting_signature')
        }
        return result('awaiting_signature', 'get_signed')
      }
      if (!started) return result('in_repair', 'book_trades')
      return result('in_repair', 'works_underway')
    }
    if (visitsDone && !job.completion_approved_at && works.length === 0) return result('in_repair', 'record_signoff')
    if (works.length > 0 && allPaid) return result('closed', null, 'complete')
    if (works.length === 0) {
      return result('invoicing', tradeInvoices.some(i => i.status !== 'approved' && i.status !== 'paid') ? 'trade_invoices' : 'invoice_insurer')
    }
    if (works.some(i => i.status === 'draft')) return result('invoicing', 'invoice_insurer')
    if (unpaid.some(i => i.status === 'draft' && FEE_TYPES.has(i.invoice_type ?? ''))) return result('invoicing', 'invoice_fee')
    // Every invoice is out: finished, unless work went out since, or the homeowner hasn't said they're happy
    const lastInvoiced = Math.max(0, ...works.map(i => Date.parse(i.created_at ?? '') || 0))
    if (workSentSince(ctx, Math.max(lastInvoiced, Date.parse(job.completion_approved_at ?? '') || 0))) return result('in_repair', 'works_underway')
    if (!job.completion_approved_at && lastInvoiced >= Date.parse(TCC_COUNTS_FROM)) return result('in_repair', 'record_signoff')
    return result('finished', 'awaiting_payment')
  }

  if (declined) {
    // A declined claim still owes its report fee: closed once that's paid
    if (unpaid.length) return feeOwed(unpaid)
    return result('closed', null, 'declined')
  }

  if (sent) {
    // Never decided: finished while its report fee shows unpaid, then closed
    if (job.lapsed_at) return unpaid.length ? feeOwed(unpaid) : result('closed', null, 'no_decision')
    return result('awaiting_decision', 'waiting_on_insurer')
  }

  // Not quoted (or the quote's still being written)
  const reports = ctx.reports.filter(r => !r.deleted_at && r.status !== 'cancelled')
  const reportSent = reports.some(r => r.status === 'sent')
  const quoting = statuses.has('draft') || statuses.has('ready')
  if (reportSent && !quoting) {
    // A report-only job (a make safe, a roof report): invoice it, then it's done
    if (ours.length === 0) return result('invoicing', 'invoice_fee')
    if (allPaid) return result('closed', null, 'complete')
    return feeOwed(unpaid)
  }

  // Attended once the field app is submitted. Lodging makes a draft quote and
  // report straight away, so those don't count while an inspection is still to
  // be done — a draft quote only means quoting on a job with no inspection.
  const inspection = ctx.inspections.find(i => i.status !== 'cancelled') ?? null
  const visited = !!inspection?.form_submitted_at || ['submitted', 'sent_and_locked', 'review_and_send_all_docs'].includes(inspection?.status ?? '')
  const ready = statuses.has('ready') || reports.some(r => r.status === 'complete')
  if (visited || ready || (statuses.has('draft') && !inspection)) {
    return result('assessment', ready ? 'submit' : 'write_report')
  }
  const booked = ctx.hasAppointment || inspection?.status === 'appointment_confirmed'
  return result('awaiting_attendance', booked ? 'attend' : 'book_inspection')
}

/**
 * The old stage key that matches a phase and step, still written to
 * jobs.current_stage so what reads it (the job page's action buttons, the
 * signing flow, email-to-job matching) agrees with the phase.
 */
export function legacyStage(r: PhaseResult, overrideStage: string | null = null): string {
  if (overrideStage === 'on_hold') return 'on_hold'
  if (r.phase === 'closed') return r.closedReason === 'cancelled' ? 'cancelled' : 'complete'
  const byStep: Record<PhaseStep, string> = {
    book_inspection: 'awaiting_schedule', attend: 'inspection_scheduled', write_report: 'awaiting_compilation', submit: 'awaiting_compilation',
    waiting_on_insurer: 'sent_awaiting_approval',
    get_signed: 'approved_awaiting_signoff', awaiting_signature: 'awaiting_signed_document', awaiting_signature_excess: 'awaiting_signed_document', confirm_signature: 'awaiting_signed_document', book_trades: 'signed_build_schedule',
    works_underway: 'repairs_in_progress', record_signoff: 'awaiting_completion_signoff',
    trade_invoices: 'awaiting_trade_invoices', invoice_insurer: 'ready_to_invoice', invoice_fee: 'ready_to_invoice', awaiting_payment: 'invoiced_awaiting_payment',
  }
  return r.step ? byStep[r.step] : 'awaiting_compilation'
}

// ── Loading, saving, and the stale-job sweep ──

type CurrentPhase = { tenant_id: string | null; phase: string | null; phase_step: string | null; phase_since: string | null; closed_reason: string | null; created_at: string | null; current_stage: string | null }

export async function loadPhaseContext(db: SupabaseClient, jobId: string): Promise<PhaseContext & { current: CurrentPhase } | null> {
  const [{ data: job }, { data: quotes }, { data: reports }, { data: inspections }, { data: visits }, { data: invoices }, { count }, { data: signing }, { data: workOrders }] = await Promise.all([
    db.from('jobs').select('override_stage, homeowner_signoff_sent_at, homeowner_signoff_received_at, completion_approved_at, lapsed_at, closed_by_hand, tenant_id, phase, phase_step, phase_since, closed_reason, created_at, current_stage').eq('id', jobId).maybeSingle(),
    db.from('quotes').select('status, created_at').eq('job_id', jobId).eq('is_active_version', true),
    db.from('reports').select('report_type, status, deleted_at').eq('job_id', jobId),
    db.from('inspections').select('status, form_submitted_at').eq('job_id', jobId),
    db.from('work_order_visits').select('status, work_order_id').eq('job_id', jobId),
    db.from('invoices').select('direction, invoice_type, status, created_at').eq('job_id', jobId),
    db.from('calendar_events').select('id', { count: 'exact', head: true }).eq('job_id', jobId).neq('status', 'cancelled'),
    db.from('signing_requests').select('status, stage_confirmed_at').eq('job_id', jobId),
    db.from('work_orders').select('id, status, created_at').eq('job_id', jobId),
  ])
  if (!job) return null
  const j = job as PhaseContext['job'] & CurrentPhase
  return {
    job: j,
    quotes: (quotes as { status: string | null }[] | null) ?? [],
    reports: (reports as PhaseContext['reports'] | null) ?? [],
    inspections: (inspections as PhaseContext['inspections'] | null) ?? [],
    visits: (visits as PhaseContext['visits'] | null) ?? [],
    invoices: (invoices as PhaseContext['invoices'] | null) ?? [],
    workOrders: (workOrders as PhaseContext['workOrders'] | null) ?? [],
    signing: (signing as PhaseContext['signing'] | null) ?? [],
    hasAppointment: (count ?? 0) > 0,
    current: { tenant_id: j.tenant_id ?? null, phase: j.phase, phase_step: j.phase_step ?? null, phase_since: j.phase_since, closed_reason: j.closed_reason, created_at: j.created_at, current_stage: j.current_stage },
  }
}

/** Works a job's phase out again and saves it. Returns it, or null if the job's gone */
export async function recomputePhase(db: SupabaseClient, jobId: string, at = new Date()): Promise<PhaseResult | null> {
  const ctx = await loadPhaseContext(db, jobId)
  if (!ctx) return null
  const out = computePhase(ctx)
  const moved = ctx.current.phase !== out.phase
  // The first time a job is worked out, awaiting_decision's clock starts when the quote went
  // (its sent quote's date — sending isn't timed), so a long-waiting job can lapse
  let since = ctx.current.phase_since
  if (moved || !since) {
    if (!ctx.current.phase && out.phase === 'awaiting_decision') {
      const { data } = await db.from('quotes').select('created_at').eq('job_id', jobId).eq('is_active_version', true).eq('status', 'sent').order('created_at', { ascending: false }).limit(1)
      since = ((data as { created_at: string }[] | null) ?? [])[0]?.created_at ?? ctx.current.created_at ?? at.toISOString()
    } else {
      since = at.toISOString()
    }
  }
  const stage = legacyStage(out, ctx.job.override_stage)
  const { error } = await db.from('jobs').update({
    phase: out.phase, phase_step: out.step, closed_reason: out.closedReason, phase_since: since, phase_stale: false,
    ...(stage !== ctx.current.current_stage ? { current_stage: stage, current_stage_updated_at: at.toISOString() } : {}),
    // An approval after a lapse reopens the job
    ...(ctx.job.lapsed_at && out.phase !== 'closed' && !lapseHolds(ctx) ? { lapsed_at: null } : {}),
  }).eq('id', jobId)
  // Not saved: not said either, or the flagged job would log the same move every minute
  if (error) {
    console.error(`[phase] job ${jobId} not saved:`, error.message)
    return out
  }
  // Into the job's ledger: a move to another phase or step (not the first time a job is worked out)
  const changed = moved || (ctx.current.phase_step ?? null) !== out.step || (ctx.current.closed_reason ?? null) !== out.closedReason
  if (ctx.current.phase && changed && ctx.current.tenant_id) {
    const { recordSystemEvent } = await import('@/lib/activity/log')
    const now = describePhase({ phase: out.phase, phase_step: out.step, closed_reason: out.closedReason })
    await recordSystemEvent({
      tenantId: ctx.current.tenant_id, jobId, event: 'job.phase', service: db as never,
      summary: moved ? `Moved to ${now} (was ${phaseLabel(ctx.current.phase)})` : `Next step: ${now}`,
      // The move as data, for the learning module to see what happens at each step
      facts: {
        from: { phase: ctx.current.phase, step: ctx.current.phase_step ?? null, closed_reason: ctx.current.closed_reason ?? null },
        to: { phase: out.phase, step: out.step, closed_reason: out.closedReason },
      },
    })
  }
  return out
}

/** The minute cron: jobs flagged since anything they're worked out from changed */
export async function recomputeStalePhases(db: SupabaseClient, limit = 100): Promise<number> {
  const { data } = await db.from('jobs').select('id').eq('phase_stale', true).limit(limit)
  let n = 0
  for (const j of (data as { id: string }[] | null) ?? []) {
    try {
      await recomputePhase(db, j.id)
      n++
    } catch (err) {
      console.error(`[phase] job ${j.id} not worked out:`, err)
    }
  }
  return n
}
