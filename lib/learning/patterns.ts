import type { SupabaseClient } from '@supabase/supabase-js'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { PHASES } from '@/lib/jobs/phase-labels'
import { eventLabel, MISSABLE_EVENTS } from './observed'

// What the office normally does next (tech spec §24.10; plan Phase 3),
// counted by plain code from the who-did-what log — every job's steps in
// order, however they were done (a card, by hand, by voice) — so the nightly
// review and the office manual read a page of patterns, not the raw log.
// Counts only, never timings: how fast things should happen comes from the
// owner (the manual's standards page), not from how slow they have been.

export const PATTERN_DAYS = 90
/** A step this many days after the last isn't "next" */
const NEXT_WITHIN_DAYS = 14
/** Seen fewer times than this: not a pattern */
const MIN_TIMES = 3

/** Steps on a job that make up the workflow */
const STEP_EVENTS = new Set<string>([...MISSABLE_EVENTS, 'create_quote', 'create_report', 'add_todo', 'invoice.paid', 'reopen_job'])

export type Pattern = { after: string; next: string; times: number; of: number }

type Row = { job_id: string; event: string; facts: Record<string, unknown> | null; created_at: string }

/** A log entry as a workflow step: its key, or null when it isn't one */
export function stepKey(r: Pick<Row, 'event' | 'facts'>): string | null {
  if (r.event === 'job.phase') {
    const to = (r.facts?.to as { phase?: string } | undefined)?.phase
    return to ? `phase:${to}` : null
  }
  return STEP_EVENTS.has(r.event) ? r.event : null
}

export function stepLabel(key: string): string {
  if (key.startsWith('phase:')) {
    const p = key.slice(6)
    return `job moved to "${PHASES.find(x => x.key === p)?.label ?? p.replace(/_/g, ' ')}"`
  }
  return eventLabel(key)
}

/** Counts what came next after each step, job by job */
export function countPatterns(rows: Row[]): Pattern[] {
  const byJob = new Map<string, Row[]>()
  for (const r of rows) {
    if (!stepKey(r)) continue
    if (!byJob.has(r.job_id)) byJob.set(r.job_id, [])
    byJob.get(r.job_id)!.push(r)
  }
  const pairs = new Map<string, Map<string, number>>()
  for (const list of byJob.values()) {
    list.sort((a, b) => (a.created_at < b.created_at ? -1 : 1))
    for (let i = 0; i < list.length - 1; i++) {
      const a = stepKey(list[i])!
      // A run of the same step counts once, from its last
      if (stepKey(list[i + 1]) === a) continue
      const later = list[i + 1]
      if (!later || Date.parse(later.created_at) - Date.parse(list[i].created_at) > NEXT_WITHIN_DAYS * 86_400_000) {
        continue
      }
      const b = stepKey(later)!
      if (!pairs.has(a)) pairs.set(a, new Map())
      pairs.get(a)!.set(b, (pairs.get(a)!.get(b) ?? 0) + 1)
    }
  }
  const out: Pattern[] = []
  for (const [after, nexts] of pairs) {
    const of = [...nexts.values()].reduce((s, n) => s + n, 0)
    if (of < MIN_TIMES) continue
    for (const [next, times] of [...nexts].sort((x, y) => y[1] - x[1]).slice(0, 2)) {
      if (times >= MIN_TIMES || times / of >= 0.5) out.push({ after, next, times, of })
    }
  }
  return out.sort((x, y) => y.of - x.of || y.times - x.times)
}

/** The last 90 days' patterns for a company, Midcity's jobs left out */
export async function officePatterns(db: SupabaseClient, tenantId: string, now = new Date()): Promise<Pattern[]> {
  const since = new Date(now.getTime() - PATTERN_DAYS * 86_400_000).toISOString()
  const [{ data, error }, { data: midcity }] = await Promise.all([
    db.from('activity_log').select('job_id, event, facts, created_at')
      .eq('tenant_id', tenantId).eq('outcome', 'done').gte('created_at', since).not('job_id', 'is', null).not('event', 'is', null)
      .order('created_at', { ascending: true }).limit(20_000),
    db.from('jobs').select('id').eq('tenant_id', tenantId).eq('insurer', FIELD_APP_INSURER),
  ])
  if (error) throw new Error(error.message)
  const skip = new Set(((midcity ?? []) as { id: string }[]).map(j => j.id))
  return countPatterns(((data ?? []) as Row[]).filter(r => r.job_id && r.event && !skip.has(r.job_id)))
}

/** The patterns as the AI reads them; '' when there are none */
export function formatPatterns(patterns: Pattern[], limit = 30): string {
  if (!patterns.length) return ''
  return `WHAT THE OFFICE NORMALLY DOES NEXT (counted from the last ${PATTERN_DAYS} days of what was done on jobs — by card, by hand or by voice; counts, not timings)\n${patterns.slice(0, limit).map(p => `- After ${stepLabel(p.after)} → ${stepLabel(p.next)}: ${p.times} of ${p.of} times`).join('\n')}`
}

/** What the patterns say, without the counts: changes only when a pattern appears or goes */
export function patternsKey(patterns: Pattern[]): string {
  return patterns.filter(p => p.times / p.of >= 0.6).map(p => `${p.after}>${p.next}`).sort().join('|')
}
