import Link from 'next/link'
import { MobileShell } from '@/components/mobile/MobileShell'
import { mayDo, mobileUser } from '@/lib/mobile/page-user'
import { mailDb } from '@/lib/mail/sync'
import { listStatements } from '@/lib/bills/statements'

// Statements on the phone (tech spec §29, §28.11): the ones to check first,
// then the latest checked. Tap one for what didn't match.

const money = (v: number | null | undefined) => (v == null ? '—' : new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(Number(v)))
const date = (s: string | null | undefined) => (s ? new Date(`${s.slice(0, 10)}T00:00:00`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) : '—')

export default async function MobileStatementsPage() {
  const me = await mobileUser()
  if (!(await mayDo(me, 'bills.approve'))) {
    return <MobileShell title="Statements" back="/m/bills"><div className="mp-empty">Bills to pay is for admins.</div></MobileShell>
  }
  const all = await listStatements(mailDb(), me.tenantId, { status: 'all', limit: 40 })
  const toCheck = all.filter(s => s.status === 'to_review')
  const checked = all.filter(s => s.status === 'reviewed').slice(0, 15)
  const row = (s: typeof all[number]) => (
    <Link key={s.id} href={`/m/bills/statements/${s.id}`} className="mp-row">
      <div className="mp-row-main">
        <div className="mp-row-title">{s.supplier_name ?? s.from_email ?? 'A supplier'}</div>
        <div className="mp-row-sub">Statement {date(s.statement_date)} · balance {money(s.closing_balance)}</div>
        {s.read_status === 'failed' ? <span className="mp-chip block">Couldn&apos;t be read</span>
          : s.problem_count ? <span className="mp-chip warn">{s.problem_count} to look at</span> : <span className="mp-chip ok">All match</span>}
      </div>
      <span className="mp-chev">›</span>
    </Link>
  )
  return (
    <MobileShell title="Statements" back="/m/bills">
      <div className="mp-note">Statements that trades and suppliers email are read and checked against the invoices on record by themselves. Add one by hand on the full site.</div>
      <div className="mp-section">To check</div>
      {toCheck.length ? <div className="mp-list">{toCheck.map(row)}</div> : <div className="mp-empty">Nothing to check.</div>}
      {checked.length > 0 && <><div className="mp-section">Checked</div><div className="mp-list">{checked.map(row)}</div></>}
    </MobileShell>
  )
}
