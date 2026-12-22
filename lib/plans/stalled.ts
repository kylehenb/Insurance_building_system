import type { SupabaseClient } from '@supabase/supabase-js'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { STEP_LABELS, type PhaseStep } from '@/lib/jobs/phase-labels'

// Stalled jobs (tech spec §26.2): the job planner looks at a job when
// something happens on it, or when its last plan said to look again. A job
// sitting on a step that's the office's to do — book the inspection, book the
// trades, confirm the signing — with nothing arriving and nothing open on it
// can go unseen. Each morning, the ones that have sat past their step's usual
// time with no open card are handed to the planner (a 'stalled' signal), so
// the next step comes up as the job's card. The planner decides: if it's
// really waiting on someone, it says so and sets when to look again.
//
// Steps that wait on someone else (the insurer's decision, the homeowner's
// signature, payment) aren't chased from here: the office doesn't chase
// decisions or payments (§23.15).

const DAY_MS = 86_400_000

/** The office's own steps, and how many days a job may sit on one before it's looked at */
export const OFFICE_STEPS: Partial<Record<PhaseStep, number>> = {
  book_inspection: 1,
  write_report: 3,
  submit: 3,
  get_signed: 2,
  confirm_signature: 1,
  book_trades: 3,
  works_underway: 21,
  record_signoff: 3,
  trade_invoices: 14,
  invoice_insurer: 2,
  invoice_fee: 2,
}

/** A job handed to the planner again only after this many days */
export const RENUDGE_DAYS = 7

/** Stalled jobs handed to the planner a morning, per company (longest first) */
export const DAILY_STALLED = 5

type JobRow = {
  id: string; job_number: string | null; insurer: string | null; phase_step: string | null; phase_since: string | null
  override_stage: string | null; plan_due_at: string | null; stall_nudged_at: string | null; plan?: { turn?: string | null } | null
}

export type StalledJob = { id: string; jobNumber: string; step: PhaseStep; days: number }

/** The company's open jobs sitting past their office step's time with nothing open on them, longest first */
export async function stalledJobs(db: SupabaseClient, tenantId: string, at = new Date()): Promise<StalledJob[]> {
  const steps = Object.keys(OFFICE_STEPS)
  const { data } = await db.from('jobs')
    .select('id, job_number, insurer, phase_step, phase_since, override_stage, plan_due_at, stall_nudged_at, plan')
    .eq('tenant_id', tenantId).neq('phase', 'closed').in('phase_step', steps)
  const jobs = ((data as JobRow[] | null) ?? []).filter(j =>
    j.insurer !== FIELD_APP_INSURER && j.override_stage !== 'on_hold' && j.phase_since)
  const now = at.getTime()
  const late = jobs.flatMap(j => {
    const step = j.phase_step as PhaseStep
    const days = Math.floor((now - Date.parse(j.phase_since!)) / DAY_MS)
    if (days < OFFICE_STEPS[step]!) return []
    // Looked at again soon anyway (the plan asked for it within a day)
    if (j.plan_due_at && Date.parse(j.plan_due_at) - now < DAY_MS) return []
    // Someone else's move, or left for now, with its day still to come (moves.ts)
    if (j.plan?.turn && j.plan.turn !== 'ours' && j.plan_due_at && Date.parse(j.plan_due_at) > now) return []
    // Handed over recently: the planner had its say
    if (j.stall_nudged_at && now - Date.parse(j.stall_nudged_at) < RENUDGE_DAYS * DAY_MS) return []
    return [{ id: j.id, jobNumber: j.job_number ?? '', step, days }]
  })
  if (!late.length) return []

  // Anything open on the job (its card, a to-do, a wait) means it's being looked after
  const { data: open } = await db.from('action_queue').select('job_id')
    .eq('tenant_id', tenantId).in('job_id', late.map(j => j.id)).in('status', ['pending', 'failed'])
  const busy = new Set(((open as { job_id: string }[] | null) ?? []).map(r => r.job_id))
  // Something already waiting for the planner
  const { data: queued } = await db.from('job_plan_signals').select('job_id').in('job_id', late.map(j => j.id))
  for (const r of (queued as { job_id: string }[] | null) ?? []) busy.add(r.job_id)

  return late.filter(j => !busy.has(j.id)).sort((a, b) => b.days - a.days)
}

/** What the planner is told about a stalled job */
export function stalledText(j: StalledJob): string {
  // Kept under the 200 characters a signal holds
  return `${j.days} day${j.days === 1 ? '' : 's'} on "${STEP_LABELS[j.step]}", nothing open on the job. What moves it on? If done or waiting on someone, say so and when to look again.`
}

/** The morning: hands each company's stalled jobs to the job planner (at most DAILY_STALLED). Returns the job numbers. Never throws */
export async function nudgeStalledJobs(db: SupabaseClient, tenantId: string, at = new Date()): Promise<string[]> {
  try {
    const jobs = (await stalledJobs(db, tenantId, at)).slice(0, DAILY_STALLED)
    for (const j of jobs) {
      await db.rpc('add_job_plan_signal', { p_job: j.id, p_tenant: tenantId, p_kind: 'stalled', p_text: stalledText(j) })
      await db.from('jobs').update({ stall_nudged_at: at.toISOString() }).eq('id', j.id)
    }
    return jobs.map(j => j.jobNumber)
  } catch (err) {
    const { logError } = await import('@/lib/health/errors')
    await logError('stalled-jobs', err, { tenantId })
    return []
  }
}
