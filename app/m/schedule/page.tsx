import Link from 'next/link'
import type { SupabaseClient } from '@supabase/supabase-js'
import { MobileShell } from '@/components/mobile/MobileShell'
import { mobileUser } from '@/lib/mobile/page-user'
import { createServiceClient } from '@/lib/supabase/server'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { addDays, dayLabel, KIND_LABELS, loadSchedule, perthDate, scheduleByDay } from '@/lib/schedule/schedule'

// The schedule on the phone (tech spec §29): inspections, trade visits and
// appointments, day by day for the next two weeks (or the next month) —
// everyone's or just mine. The same loadSchedule as the calendar.

type Props = { searchParams: Promise<{ who?: string; days?: string }> }

export default async function MobileSchedulePage({ searchParams }: Props) {
  const me = await mobileUser()
  const { who = 'all', days = '14' } = await searchParams
  const span = days === '31' ? 31 : 14
  const from = perthDate()
  const to = addDays(from, span - 1)
  const db = createServiceClient()
  const entries = await loadSchedule(db as unknown as SupabaseClient, me.tenantId, { from, to, ...(who === 'me' ? { personId: me.userId, includeUnassigned: false } : {}) }).catch(() => [])

  // Midcity's jobs are another builder's: left out
  const jobIds = [...new Set(entries.map(e => e.job_id))]
  const { data: midcity } = jobIds.length
    ? await db.from('jobs').select('id').eq('tenant_id', me.tenantId).in('id', jobIds).eq('insurer', FIELD_APP_INSURER)
    : { data: [] }
  const skip = new Set((midcity ?? []).map(j => j.id))
  const byDay = scheduleByDay(entries.filter(e => !skip.has(e.job_id)), from, to)
  const q = (p: Record<string, string>) => `/m/schedule?${new URLSearchParams({ who, days: String(span), ...p })}`

  return (
    <MobileShell title="Schedule" right={<Link href="/dashboard/calendar?desktop=1">Calendar</Link>}>
      <div className="mp-seg">
        <Link href={q({ who: 'all' })} className={who !== 'me' ? 'on' : ''}>Everyone</Link>
        <Link href={q({ who: 'me' })} className={who === 'me' ? 'on' : ''}>Mine</Link>
        <Link href={q({ days: '14' })} className={span === 14 ? 'on' : ''}>2 weeks</Link>
        <Link href={q({ days: '31' })} className={span === 31 ? 'on' : ''}>Month</Link>
      </div>
      {byDay.every(d => !d.entries.length) && <div className="mp-empty">Nothing booked.</div>}
      {byDay.filter(d => d.entries.length).map(d => (
        <section key={d.date}>
          <div className="mp-section">{d.date === from ? 'Today' : d.date === addDays(from, 1) ? 'Tomorrow' : dayLabel(d.date)}</div>
          <div className="mp-list">
            {d.entries.map(e => (
              <Link key={`${e.source.type}-${e.source.id}-${d.date}`} href={`/m/jobs/${e.job_id}`} className="mp-row">
                <div style={{ width: 52, flexShrink: 0, fontSize: 13, fontWeight: 700 }}>{e.time ?? 'All day'}</div>
                <div className="mp-row-main">
                  <div className="mp-row-title">{e.who ?? KIND_LABELS[e.kind]}{e.day_of ? ` · day ${e.day_of.day} of ${e.day_of.days}` : ''}</div>
                  <div className="mp-row-sub">{KIND_LABELS[e.kind]} · {e.job_number}{e.address ? ` · ${e.address}` : ''}</div>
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
