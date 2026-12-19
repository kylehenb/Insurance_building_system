import { MobileShell } from '@/components/mobile/MobileShell'
import { mayDo, mobileUser } from '@/lib/mobile/page-user'
import { MobileBill } from './MobileBill'

// One bill on the phone (tech spec §29): the invoice, its checks, the
// allocation, what on the job agreed to more, and approve / decline / hold —
// the same /api/bills/[billId] as the desk's panel.

type Props = { params: Promise<{ billId: string }> }

export default async function MobileBillPage({ params }: Props) {
  const me = await mobileUser()
  const { billId } = await params
  if (!(await mayDo(me, 'bills.approve'))) {
    return <MobileShell title="Invoice" back="/m/bills"><div className="mp-empty">Bills to pay is for admins.</div></MobileShell>
  }
  return (
    <MobileShell title="Invoice" back="/m/bills">
      <MobileBill billId={billId} />
    </MobileShell>
  )
}
