import Link from 'next/link'
import { MobileShell } from '@/components/mobile/MobileShell'
import { mayDo, mobileUser } from '@/lib/mobile/page-user'

// More (tech spec §29): the rest of IRC Master. The pages built for the
// phone first, then the full site's pages — they open in the full site
// (it stays the full site until "Phone view" is chosen again).

const FULL: { label: string; href: string; sub: string }[] = [
  { label: 'Mail', href: '/dashboard/mail', sub: 'The office inbox' },
  { label: 'Insurer orders', href: '/dashboard/insurer-orders', sub: 'New orders to lodge' },
  { label: 'Calendar', href: '/dashboard/calendar', sub: 'The full calendar' },
  { label: 'Quotes', href: '/dashboard/quotes', sub: 'Every quote' },
  { label: 'Invoices', href: '/dashboard/invoices', sub: 'Invoices to insurers' },
  { label: 'Trades', href: '/dashboard/trades', sub: 'Trades and their details' },
  { label: 'Clients', href: '/dashboard/clients', sub: 'Insurers and clients' },
  { label: 'Settings', href: '/dashboard/settings', sub: 'Users, permissions, templates' },
]

export default async function MobileMorePage() {
  const me = await mobileUser()
  const bank = await mayDo(me, 'bills.bank_details')
  return (
    <MobileShell title="More">
      <div className="mp-section">On the phone</div>
      <div className="mp-list">
        <Link href="/m/actions" className="mp-row"><div className="mp-row-main"><div className="mp-row-title">To do</div><div className="mp-row-sub">Action cards, follow-ups, approvals</div></div><span className="mp-chev">›</span></Link>
        <Link href="/m/phone" className="mp-row"><div className="mp-row-main"><div className="mp-row-title">Phone</div><div className="mp-row-sub">Texts, calls and voicemail on the business number</div></div><span className="mp-chev">›</span></Link>
        <Link href="/m/jobs" className="mp-row"><div className="mp-row-main"><div className="mp-row-title">Jobs</div><div className="mp-row-sub">Search, contacts, notes, costs</div></div><span className="mp-chev">›</span></Link>
        <Link href="/m/bills" className="mp-row"><div className="mp-row-main"><div className="mp-row-title">Bills to pay</div><div className="mp-row-sub">Approve trade and supplier invoices</div></div><span className="mp-chev">›</span></Link>
        <Link href="/m/schedule" className="mp-row"><div className="mp-row-main"><div className="mp-row-title">Schedule</div><div className="mp-row-sub">Inspections and trade visits</div></div><span className="mp-chev">›</span></Link>
        <Link href="/voice-test" className="mp-row"><div className="mp-row-main"><div className="mp-row-title">Offline voice test</div><div className="mp-row-sub">Try a guided inspection with no signal</div></div><span className="mp-chev">›</span></Link>
      </div>
      <div className="mp-section">Full site</div>
      <div className="mp-list">
        {bank && <Link href="/dashboard/bills/bank?desktop=1" className="mp-row"><div className="mp-row-main"><div className="mp-row-title">Bank details</div><div className="mp-row-sub">Approve trades&apos; bank accounts</div></div><span className="mp-chev">›</span></Link>}
        {FULL.map(p => (
          <Link key={p.href} href={`${p.href}?desktop=1`} className="mp-row">
            <div className="mp-row-main"><div className="mp-row-title">{p.label}</div><div className="mp-row-sub">{p.sub}</div></div>
            <span className="mp-chev">›</span>
          </Link>
        ))}
        <Link href="/dashboard?desktop=1" className="mp-row"><div className="mp-row-main"><div className="mp-row-title">Full site</div><div className="mp-row-sub">Everything, laid out for a computer</div></div><span className="mp-chev">›</span></Link>
      </div>
      <p className="mp-note">Signed in as {me.name}. Add this page to your Home Screen (Share → Add to Home Screen) to open IRC like an app.</p>
    </MobileShell>
  )
}
