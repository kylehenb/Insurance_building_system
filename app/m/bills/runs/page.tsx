import { MobileShell } from '@/components/mobile/MobileShell'
import { mayDo, mobileUser } from '@/lib/mobile/page-user'
import { MobileRuns } from './MobileRuns'

// Payment runs on the phone (tech spec §29, §28.9): what's due to pay, make a
// run, and the runs — the same /api/bills/runs as the desk's screen.

export default async function MobilePaymentRunsPage() {
  const me = await mobileUser()
  if (!(await mayDo(me, 'bills.pay'))) {
    return <MobileShell title="Payment runs" back="/m/bills"><div className="mp-empty">Payment runs are for admins.</div></MobileShell>
  }
  return (
    <MobileShell title="Payment runs" back="/m/bills">
      <MobileRuns />
    </MobileShell>
  )
}
