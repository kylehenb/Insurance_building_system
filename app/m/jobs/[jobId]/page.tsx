import Link from 'next/link'
import { notFound } from 'next/navigation'
import type { SupabaseClient } from '@supabase/supabase-js'
import { MobileShell } from '@/components/mobile/MobileShell'
import { JobCostsPanel } from '@/components/costs/JobCostsPanel'
import { mayDo, mobileUser } from '@/lib/mobile/page-user'
import { createServiceClient } from '@/lib/supabase/server'
import { isFieldAppJob } from '@/lib/jobs/field-app'
import { describePhase } from '@/lib/jobs/phase-labels'
import { jobContacts, ROLE_LABELS } from '@/lib/jobs/details'
import { listJobNotes } from '@/lib/communications/notes'
import { addDays, dayLabel, loadSchedule, perthDate, KIND_LABELS } from '@/lib/schedule/schedule'
import { AddNote } from './AddNote'
import { PhoneButtons } from '@/components/mobile/PhoneButtons'
import { getLine } from '@/lib/phone/lines'
import { phoneConfigured } from '@/lib/phone/twilio'
import { canText, toE164 } from '@/lib/phone/numbers'

// One job on the phone (tech spec §29): who and where, the phase, the
// contacts (text or call from the business number, or email), what's booked, the work orders, the costs
// and margin, and the latest notes with a box to add one. Everything else is
// on the full job page.

type Props = { params: Promise<{ jobId: string }> }

const WO_STATUS: Record<string, string> = {
  pending: 'Not sent', engaged: 'Sent', works_complete: 'Works complete', invoice_received: 'Invoice in', cancelled: 'Cancelled',
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-AU', { timeZone: 'Australia/Perth', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '')

export default async function MobileJobPage({ params }: Props) {
  const me = await mobileUser()
  const { jobId } = await params
  const db = createServiceClient()
  const { data: job } = await db.from('jobs').select('*').eq('tenant_id', me.tenantId).eq('id', jobId).maybeSingle()
  if (!job) notFound()

  const today = perthDate()
  const [{ data: wos }, notes, schedule, seeCosts, addNotes, line, mayCall] = await Promise.all([
    db.from('work_orders').select('id, work_order_ref, trade_name, status, work_type').eq('tenant_id', me.tenantId).eq('job_id', jobId).order('sequence_order', { ascending: true }),
    listJobNotes(db, { tenantId: me.tenantId, jobId, limit: 5 }).catch(() => []),
    loadSchedule(db as unknown as SupabaseClient, me.tenantId, { from: today, to: addDays(today, 60), jobId }).catch(() => []),
    mayDo(me, 'financials.view'),
    mayDo(me, 'jobs.notes'),
    getLine(db, me.tenantId).catch(() => null),
    mayDo(me, 'phone.calls'),
  ])
  // Through the business number once it's set up and you may use it; else your own phone
  const business = !!line && phoneConfigured() && mayCall
  const contacts = jobContacts(job as unknown as Record<string, unknown>).filter(c => c.name || c.phone || c.email)
  const workOrders = (wos ?? []).filter(w => w.status !== 'cancelled')

  return (
    <MobileShell title={job.job_number} back="/m/jobs" right={<Link href={`/dashboard/jobs/${jobId}?desktop=1`}>Full job</Link>}>
      <div className="mp-card">
        <div style={{ fontSize: 18, fontWeight: 700, lineHeight: 1.3 }}>{job.property_address || 'No address'}</div>
        <div className="mp-row-sub" style={{ marginTop: 4 }}>{describePhase(job as unknown as Parameters<typeof describePhase>[0])}</div>
        <div style={{ marginTop: 8 }}>
          {job.insured_name && <div className="mp-kv"><span>Insured</span><span>{job.insured_name}</span></div>}
          {job.insurer && <div className="mp-kv"><span>Insurer</span><span>{job.insurer}</span></div>}
          {job.claim_number && <div className="mp-kv"><span>Claim</span><span>{job.claim_number}</span></div>}
          {job.adjuster && <div className="mp-kv"><span>Adjuster</span><span>{job.adjuster}</span></div>}
          {job.loss_type && <div className="mp-kv"><span>Loss</span><span>{job.loss_type}</span></div>}
        </div>
        {job.property_address && (
          <div className="mp-btns" style={{ marginTop: 10 }}>
            <a className="mp-btn" href={`https://maps.apple.com/?q=${encodeURIComponent(job.property_address)}`}>Directions</a>
          </div>
        )}
      </div>

      {isFieldAppJob(job) && <div className="mp-note">A Midcity job — its money isn&apos;t IRC&apos;s.</div>}

      {contacts.length > 0 && (
        <>
          <div className="mp-section">Contacts</div>
          <div className="mp-list">
            {contacts.map(c => (
              <div key={c.slot} className="mp-row">
                <div className="mp-row-main">
                  <div className="mp-row-title">{c.name || 'No name'}</div>
                  <div className="mp-row-sub">{c.slot === 'insured' ? 'Insured' : c.type ?? 'Contact'}{c.roles.filter(r => r !== 'insured').map(r => ` · ${ROLE_LABELS[r]}`).join('')}</div>
                </div>
                {c.email && <a className="mp-btn" href={`mailto:${c.email}`} style={{ padding: '8px 12px' }}>Email</a>}
                {c.phone && <PhoneButtons phone={toE164(c.phone) ?? c.phone} jobId={job.id} business={business} canText={canText(toE164(c.phone))} />}
              </div>
            ))}
          </div>
        </>
      )}

      <div className="mp-section">Booked</div>
      <div className="mp-list">
        {schedule.length === 0 && <div className="mp-row"><span className="mp-row-sub">Nothing booked in the next 60 days.</span></div>}
        {schedule.slice(0, 8).map(e => (
          <div key={`${e.source.type}-${e.source.id}-${e.start_date}`} className="mp-row">
            <div className="mp-row-main">
              <div className="mp-row-title">{e.who ?? KIND_LABELS[e.kind]}</div>
              <div className="mp-row-sub">{dayLabel(e.start_date)}{e.end_date !== e.start_date ? ` – ${dayLabel(e.end_date)}` : ''}{e.time ? ` · ${e.time}` : ''} · {e.title}</div>
            </div>
          </div>
        ))}
      </div>

      {workOrders.length > 0 && !seeCosts && (
        <>
          <div className="mp-section">Work orders</div>
          <div className="mp-list">
            {workOrders.map(w => (
              <div key={w.id} className="mp-row">
                <div className="mp-row-main">
                  <div className="mp-row-title">{w.trade_name ?? 'Trade'}</div>
                  <div className="mp-row-sub">{w.work_order_ref}</div>
                </div>
                <span className="mp-row-sub">{WO_STATUS[w.status ?? ''] ?? w.status}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {seeCosts && !isFieldAppJob(job) && (
        <>
          <div className="mp-section">Costs & margin</div>
          {workOrders.length > 0 && (
            <div className="mp-note">{workOrders.map(w => `${w.trade_name ?? 'Trade'}: ${WO_STATUS[w.status ?? ''] ?? w.status}`).join(' · ')}</div>
          )}
          <JobCostsPanel jobId={jobId} billBase="/m/bills/" />
        </>
      )}

      <div className="mp-section">Notes</div>
      {addNotes && <AddNote jobId={jobId} />}
      <div className="mp-list">
        {notes.length === 0 && <div className="mp-row"><span className="mp-row-sub">No notes yet.</span></div>}
        {notes.map(n => (
          <div key={n.id} className="mp-row" style={{ alignItems: 'flex-start' }}>
            <div className="mp-row-main">
              <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.4 }}>{n.content}</div>
              <div className="mp-row-sub">{n.author ?? 'Note'} · {when(n.created_at)}</div>
            </div>
          </div>
        ))}
      </div>
    </MobileShell>
  )
}
