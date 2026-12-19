import Link from 'next/link'
import { MobileShell } from '@/components/mobile/MobileShell'
import { mayDo, mobileUser } from '@/lib/mobile/page-user'
import { mailDb } from '@/lib/mail/sync'
import { billTotals, listBills, type BillRow, type BillTab } from '@/lib/bills/list'
import { BILL_KIND_LABELS, payableAmount } from '@/lib/bills/types'

// Bills to pay on the phone (tech spec §29): the totals, then the invoices by
// tab — needing approval first, soonest to pay at the top. Tap one to check
// and approve it. Admin-only, like the desk's screen.

type Props = { searchParams: Promise<{ tab?: string }> }

const TABS: { key: BillTab; label: string }[] = [
  { key: 'received', label: 'To approve' },
  { key: 'needs_matching', label: 'No job' },
  { key: 'approved', label: 'Approved' },
  { key: 'paid', label: 'Paid' },
]

const money = (v: number | null | undefined) => (v == null ? '—' : new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(Number(v)))

function due(b: BillRow): string {
  if (b.kind === 'deposit' && b.status === 'received') return 'Deposit · pay now'
  if (b.days_left == null) return ''
  if (b.days_left < 0) return `${-b.days_left}d past pay-by`
  return b.days_left === 0 ? 'Pay today' : `${b.days_left}d to pay`
}

export default async function MobileBillsPage({ searchParams }: Props) {
  const me = await mobileUser()
  if (!(await mayDo(me, 'bills.approve'))) {
    return <MobileShell title="Bills"><div className="mp-empty">Bills to pay is for admins.</div></MobileShell>
  }
  const { tab: tabParam } = await searchParams
  const tab = TABS.find(t => t.key === tabParam)?.key ?? 'received'
  const db = mailDb()
  const [bills, totals, mayPay] = await Promise.all([listBills(db, me.tenantId, tab), billTotals(db, me.tenantId), mayDo(me, 'bills.pay')])

  return (
    <MobileShell title="Bills" right={<>{mayPay && <Link href="/m/bills/runs">Payment runs</Link>}<Link href="/dashboard/bills/bank?desktop=1">Bank</Link></>}>
      <div className="mp-card" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <div><div className="mp-row-sub">To approve</div><div style={{ fontSize: 18, fontWeight: 700 }}>{totals.needsApproval}</div></div>
        <div><div className="mp-row-sub">Approved to pay</div><div style={{ fontSize: 18, fontWeight: 700 }}>{money(totals.approvedToPay)}</div></div>
        <div><div className="mp-row-sub">Due this week</div><div style={{ fontSize: 18, fontWeight: 700 }}>{money(totals.dueThisWeek)}</div></div>
        <div><div className="mp-row-sub">Past pay-by</div><div style={{ fontSize: 18, fontWeight: 700, color: totals.overdue ? '#b3261e' : undefined }}>{money(totals.overdue)}</div></div>
      </div>
      <div className="mp-seg">
        {TABS.map(t => (
          <Link key={t.key} href={`/m/bills?tab=${t.key}`} className={tab === t.key ? 'on' : ''}>
            {t.label}{t.key === 'received' && totals.needsApproval ? ` ${totals.needsApproval}` : t.key === 'needs_matching' && totals.needsMatching ? ` ${totals.needsMatching}` : ''}
          </Link>
        ))}
      </div>
      {bills.length === 0 && <div className="mp-empty">Nothing here.</div>}
      {bills.length > 0 && (
        <div className="mp-list">
          {bills.map(b => {
            const flags = b.flags.filter(f => f.severity !== 'info')
            return (
              <Link key={b.id} href={`/m/bills/${b.id}`} className="mp-row" style={b.on_hold ? { opacity: 0.6 } : undefined}>
                <div className="mp-row-main">
                  <div className="mp-row-title">{b.trade_name ?? b.supplier_name ?? 'Unknown sender'}</div>
                  <div className="mp-row-sub">{b.job_number ? `${b.job_number}${b.address ? ` · ${b.address}` : ''}` : 'Not on a job yet'}</div>
                  <div style={{ marginTop: 3 }}>
                    {flags.length
                      ? flags.map(f => <span key={f.code} className={`mp-chip ${f.severity}`}>{f.message.split(/[.—]/)[0]}</span>)
                      : b.status === 'received' ? <span className="mp-chip ok">Checks pass</span> : null}
                    {b.on_hold && <span className="mp-chip warn">On hold</span>}
                    {b.auto_approved && b.status !== 'received' && <span className="mp-chip ok">Approved by itself</span>}
                  </div>
                </div>
                <div className="mp-row-end">
                  {money(payableAmount(b))}
                  <small>{BILL_KIND_LABELS[b.kind]}</small>
                  <small>{due(b)}</small>
                </div>
              </Link>
            )
          })}
        </div>
      )}
      <div className="mp-btns" style={{ marginBottom: 8 }}>
        {mayPay && <Link href="/m/bills/runs" className="mp-btn">Payment runs</Link>}
        <Link href="/m/bills/auto" className="mp-btn">Auto-approve</Link>
        <Link href="/m/bills/statements" className="mp-btn">Statements</Link>
      </div>
      <Link href="/dashboard/bills?desktop=1" className="mp-btn" style={{ width: '100%' }}>Open Bills to pay on the full site</Link>
    </MobileShell>
  )
}
