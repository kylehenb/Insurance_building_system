import Link from 'next/link'
import type { SupabaseClient } from '@supabase/supabase-js'
import { MobileShell } from '@/components/mobile/MobileShell'
import { mobileUser } from '@/lib/mobile/page-user'
import { createServiceClient } from '@/lib/supabase/server'
import { searchJobs } from '@/lib/jobs/search'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { describePhase, isDonePhase, PHASES } from '@/lib/jobs/phase-labels'

// Jobs on the phone (tech spec §29): search by address, insured, job or claim
// number; with no search, the open jobs by phase (or the closed ones).
// Midcity's jobs aren't IRC's and aren't listed.

type Props = { searchParams: Promise<{ q?: string; phase?: string }> }

interface Row { id: string; job_number: string; property_address: string | null; insured_name: string | null; insurer: string | null; phase: string | null; phase_step: string | null; closed_reason: string | null; override_stage: string | null }

export default async function MobileJobsPage({ searchParams }: Props) {
  const me = await mobileUser()
  const { q = '', phase = '' } = await searchParams
  // Untyped: the phase columns aren't in the generated types
  const db = createServiceClient() as unknown as SupabaseClient
  let rows: Row[] = []
  let heading = ''

  if (q.trim()) {
    const { matches } = await searchJobs(db, me.tenantId, q, { limit: 40 })
    const ids = matches.filter(m => m.insurer !== FIELD_APP_INSURER).map(m => m.id)
    if (ids.length) {
      const { data } = await db.from('jobs').select('id, job_number, property_address, insured_name, insurer, phase, phase_step, closed_reason, override_stage').eq('tenant_id', me.tenantId).in('id', ids)
      const byId = new Map(((data ?? []) as Row[]).map(r => [r.id, r]))
      rows = ids.map(id => byId.get(id)).filter((r): r is Row => !!r)
    }
    heading = `${rows.length} found`
  } else {
    let query = db.from('jobs').select('id, job_number, property_address, insured_name, insurer, phase, phase_step, closed_reason, override_stage')
      .eq('tenant_id', me.tenantId).neq('insurer', FIELD_APP_INSURER)
    query = phase === 'closed' ? query.eq('phase', 'closed').order('updated_at', { ascending: false }).limit(60)
      : phase ? query.eq('phase', phase).order('created_at', { ascending: false }).limit(150)
        : query.neq('phase', 'closed').neq('phase', 'finished').order('created_at', { ascending: false }).limit(150)
    const { data } = await query
    rows = (data ?? []) as Row[]
    heading = phase ? PHASES.find(p => p.key === phase)?.label ?? 'Jobs' : 'Open jobs'
  }

  // Open jobs grouped by phase, in the order a job goes through them
  const groups = q.trim() || phase
    ? [{ label: heading, rows }]
    : PHASES.filter(p => !isDonePhase(p.key)).map(p => ({ label: p.label, rows: rows.filter(r => (r.phase ?? 'awaiting_attendance') === p.key) })).filter(g => g.rows.length)

  return (
    <MobileShell title="Jobs">
      <form className="mp-search" action="/m/jobs">
        <input type="search" name="q" defaultValue={q} placeholder="Address, name, job or claim number" enterKeyHint="search" autoComplete="off" />
      </form>
      {!q.trim() && (
        <div className="mp-seg">
          <Link href="/m/jobs" className={!phase ? 'on' : ''}>Open</Link>
          <Link href="/m/jobs?phase=in_repair" className={phase === 'in_repair' ? 'on' : ''}>In repair</Link>
          <Link href="/m/jobs?phase=invoicing" className={phase === 'invoicing' ? 'on' : ''}>Invoicing</Link>
          <Link href="/m/jobs?phase=finished" className={phase === 'finished' ? 'on' : ''}>Finished</Link>
          <Link href="/m/jobs?phase=closed" className={phase === 'closed' ? 'on' : ''}>Closed</Link>
        </div>
      )}
      {rows.length === 0 && <div className="mp-empty">{q.trim() ? `No jobs match “${q}”.` : 'No jobs here.'}</div>}
      {groups.map(g => (
        <section key={g.label}>
          <div className="mp-section">{g.label} · {g.rows.length}</div>
          <div className="mp-list">
            {g.rows.map(r => (
              <Link key={r.id} href={`/m/jobs/${r.id}`} className="mp-row">
                <div className="mp-row-main">
                  <div className="mp-row-title">{r.property_address || r.job_number}</div>
                  <div className="mp-row-sub">{r.job_number}{r.insured_name ? ` · ${r.insured_name}` : ''}{r.insurer ? ` · ${r.insurer}` : ''}</div>
                  <div className="mp-row-sub">{describePhase(r)}</div>
                </div>
                <span className="mp-chev">›</span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </MobileShell>
  )
}
