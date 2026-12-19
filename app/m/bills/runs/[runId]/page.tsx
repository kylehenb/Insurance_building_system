import { MobileShell } from '@/components/mobile/MobileShell'
import { mayDo, mobileUser } from '@/lib/mobile/page-user'
import { MobileRun } from './MobileRun'

// One payment run on the phone (tech spec §29, §28.9): download the ABA file,
// mark it paid, send the remittances — /api/bills/runs/[runId].

type Props = { params: Promise<{ runId: string }> }

export default async function MobilePaymentRunPage({ params }: Props) {
  const me = await mobileUser()
  const { runId } = await params
  if (!(await mayDo(me, 'bills.pay'))) {
    return <MobileShell title="Payment run" back="/m/bills/runs"><div className="mp-empty">Payment runs are for admins.</div></MobileShell>
  }
  return (
    <MobileShell title="Payment run" back="/m/bills/runs">
      <MobileRun runId={runId} />
    </MobileShell>
  )
}
