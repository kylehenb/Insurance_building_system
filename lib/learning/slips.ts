import type { SupabaseClient } from '@supabase/supabase-js'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'

// Improve the owner, don't copy him (tech spec §24.11; plan Phase 4). How fast
// each step on a job should happen comes from the office's standards — the
// owner's words ("same day"), an insurer's deadline on the job, or "as soon
// as possible" — never from how long it has taken. How long it actually takes
// is measured against them: a late step is a slip, shown in the health check
// and the briefing, not a new normal. Midcity's jobs are left out.

export type SlipStep = {
  key: string
  label: string
  /** What starts the clock: an event, or phase:<phase> when the job moves there */
  start: string[]
  /** What stops it */
  end: string[]
  /** The job's insurer deadline for it, when the job has one */
  kpi?: 'kpi_booking_due' | 'kpi_report_due'
}

export const SLIP_STEPS: SlipStep[] = [
  { key: 'lodged_to_booked', label: 'Order lodged → inspection booked', start: ['lodge_order'], end: ['book_inspection'], kpi: 'kpi_booking_due' },
  { key: 'attended_to_report', label: 'Attended → report and quote sent', start: ['phase:assessment'], end: ['send_documents'], kpi: 'kpi_report_due' },
  { key: 'quote_to_signature', label: 'Quote approved → sent for signature', start: ['approve_quote'], end: ['send_for_signature'] },
  { key: 'signed_to_work_orders', label: 'Signed → work orders sent', start: ['phase:in_repair'], end: ['send_work_order'] },
  { key: 'repairs_to_invoice', label: 'Repairs finished → invoiced', start: ['phase:invoicing'], end: ['create_invoice'] },
]
export const SLIP_KEYS = SLIP_STEPS.map(s => s.key)

/** "As soon as possible" when the office hasn't said: by the same time the next day */
export const ASAP_HOURS = 24

export type Standard = { step: string; within_hours: number; source: 'default' | 'owner'; said: string | null }

/** How a target reads */
export function targetLabel(hours: number): string {
  if (hours <= 24) return hours === ASAP_HOURS ? 'same day' : `within ${hours} hour${hours === 1 ? '' : 's'}`
  const days = Math.round((hours / 24) * 10) / 10
  return `within ${days} day${days === 1 ? '' : 's'}`
}

/** Each step's standard: what the owner set, else as soon as possible */
export async function officeStandards(db: SupabaseClient, tenantId: string): Promise<Standard[]> {
  const { data } = await db.from('office_standards').select('step, within_hours, said').eq('tenant_id', tenantId)
  const set = new Map(((data ?? []) as { step: string; within_hours: number; said: string | null }[]).map(r => [r.step, r]))
  return SLIP_STEPS.map(s => {
    const r = set.get(s.key)
    return r ? { step: s.key, within_hours: Number(r.within_hours), source: 'owner' as const, said: r.said } : { step: s.key, within_hours: ASAP_HOURS, source: 'default' as const, said: null }
  })
}

/** Saves what the owner said a step's standard is */
export async function setStandard(db: SupabaseClient, tenantId: string, step: string, withinHours: number, said: string | null, userId: string | null): Promise<boolean> {
  if (!SLIP_KEYS.includes(step) || !Number.isFinite(withinHours) || withinHours <= 0 || withinHours > 24 * 60) return false
  const row = { tenant_id: tenantId, step, within_hours: Math.round(withinHours * 10) / 10, said: said?.slice(0, 500) ?? null, updated_by: userId, updated_at: new Date().toISOString() }
  const { data } = await db.from('office_standards').select('step').eq('tenant_id', tenantId).eq('step', step).maybeSingle()
  const { error } = data
    ? await db.from('office_standards').update(row).eq('tenant_id', tenantId).eq('step', step)
    : await db.from('office_standards').insert(row)
  if (error) throw new Error(error.message)
  return true
}

/** The standards as the AI reads them (the manual's standards page is written from them) */
export function formatStandards(standards: Standard[]): string {
  return `THE OFFICE'S STANDARDS (how fast each step should happen — the owner's words where he gave them, otherwise as soon as possible; an insurer's deadline on a job comes first)\n${standards.map(s => {
    const step = SLIP_STEPS.find(x => x.key === s.step)!
    return `- ${step.label}: ${targetLabel(s.within_hours)}${s.source === 'owner' ? ` (the owner${s.said ? `: "${s.said}"` : ''})` : ' (not set — as soon as possible)'}`
  }).join('\n')}`
}

export type Slip = {
  step: string
  label: string
  target: string
  within_hours: number
  /** Done in the period */
  done: number
  /** Their average time, hours; null with none done */
  avg_hours: number | null
  /** Done later than the standard (or the insurer's deadline) */
  late: number
  /** Started and not done yet (open jobs) */
  waiting: number
  /** Of those, past the standard now */
  overdue: { job_number: string; hours: number }[]
}

type LogRow = { job_id: string; event: string; facts: Record<string, unknown> | null; created_at: string }
type JobRow = { id: string; job_number: string | null; insurer: string | null; phase: string | null; kpi_booking_due: string | null; kpi_report_due: string | null }

const keyOf = (r: LogRow): string => {
  if (r.event !== 'job.phase') return r.event
  const to = (r.facts?.to as { phase?: string } | undefined)?.phase
  return to ? `phase:${to}` : r.event
}

/**
 * How each step went in a period: the ones finished in it (how long they
 * took against the standard), and — when the period runs to now — the ones
 * still waiting, and which are past it.
 */
export async function loadSlips(db: SupabaseClient, tenantId: string, range: { fromIso: string; toIso: string }, now = new Date()): Promise<Slip[]> {
  const standards = await officeStandards(db, tenantId)
  // A step finished in the period may have started up to two months before it
  const lookBack = new Date(Date.parse(range.fromIso) - 60 * 86_400_000).toISOString()
  const events = [...new Set(SLIP_STEPS.flatMap(s => [...s.start, ...s.end].map(e => (e.startsWith('phase:') ? 'job.phase' : e))))]
  const { data, error } = await db.from('activity_log').select('job_id, event, facts, created_at')
    .eq('tenant_id', tenantId).eq('outcome', 'done').in('event', events).gte('created_at', lookBack).lt('created_at', range.toIso)
    .order('created_at', { ascending: true }).limit(20_000)
  if (error) throw new Error(error.message)
  const rows = ((data ?? []) as LogRow[]).filter(r => r.job_id)
  const ids = [...new Set(rows.map(r => r.job_id))]
  const jobs = new Map<string, JobRow>()
  for (let i = 0; i < ids.length; i += 300) {
    const { data: j } = await db.from('jobs').select('id, job_number, insurer, phase, kpi_booking_due, kpi_report_due').eq('tenant_id', tenantId).in('id', ids.slice(i, i + 300))
    for (const row of (j ?? []) as JobRow[]) jobs.set(row.id, row)
  }
  const byJob = new Map<string, LogRow[]>()
  for (const r of rows) {
    const job = jobs.get(r.job_id)
    if (!job || job.insurer === FIELD_APP_INSURER) continue
    if (!byJob.has(r.job_id)) byJob.set(r.job_id, [])
    byJob.get(r.job_id)!.push(r)
  }
  const runsToNow = Date.parse(range.toIso) >= now.getTime() - 60_000

  return SLIP_STEPS.map(step => {
    const std = standards.find(s => s.step === step.key)!
    const out: Slip = { step: step.key, label: step.label, target: targetLabel(std.within_hours), within_hours: std.within_hours, done: 0, avg_hours: null, late: 0, waiting: 0, overdue: [] }
    let total = 0
    for (const [jobId, list] of byJob) {
      const job = jobs.get(jobId)!
      const deadline = step.kpi ? job[step.kpi] : null
      // Each start, ended by the first end after it (a second start before the end doesn't restart the clock)
      let started: LogRow | null = null
      for (const r of list) {
        const k = keyOf(r)
        if (!started && step.start.includes(k)) { started = r; continue }
        if (started && step.end.includes(k)) {
          if (r.created_at >= range.fromIso) {
            const hours = (Date.parse(r.created_at) - Date.parse(started.created_at)) / 3_600_000
            out.done++
            total += hours
            const late = deadline ? r.created_at > deadline : hours > std.within_hours
            if (late) out.late++
          }
          started = null
        }
      }
      if (started && runsToNow && job.phase !== 'closed') {
        out.waiting++
        const hours = (now.getTime() - Date.parse(started.created_at)) / 3_600_000
        const past = deadline ? now.toISOString() > deadline : hours > std.within_hours
        if (past) out.overdue.push({ job_number: job.job_number ?? '?', hours: Math.round(hours) })
      }
    }
    out.avg_hours = out.done ? Math.round((total / out.done) * 10) / 10 : null
    out.overdue.sort((a, b) => b.hours - a.hours)
    return out
  })
}

/** "2.4 days" / "5 hours" */
export function spokenHours(h: number): string {
  if (h < 24) return `${Math.max(1, Math.round(h))} hour${Math.round(h) === 1 ? '' : 's'}`
  const d = Math.round((h / 24) * 10) / 10
  return `${d} day${d === 1 ? '' : 's'}`
}

/** One line per step that's worth saying: done late on average, or waiting past the standard */
export function slipLines(slips: Slip[], opts: { waitingOnly?: boolean } = {}): string[] {
  const lines: string[] = []
  for (const s of slips) {
    const slow = !opts.waitingOnly && s.avg_hours != null && s.late > 0 && s.avg_hours > s.within_hours
    if (!slow && !s.overdue.length) continue
    const parts = [`${s.label}:`]
    if (slow) parts.push(`average ${spokenHours(s.avg_hours!)}, target ${s.target} (${s.late} of ${s.done} late).`)
    else parts.push(`target ${s.target}.`)
    if (s.overdue.length) parts.push(`${s.overdue.length} waiting past it now: ${s.overdue.slice(0, 5).map(o => `${o.job_number} (${spokenHours(o.hours)})`).join(', ')}${s.overdue.length > 5 ? '…' : ''}.`)
    lines.push(parts.join(' '))
  }
  return lines
}
