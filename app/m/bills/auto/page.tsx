import { MobileShell } from '@/components/mobile/MobileShell'
import { mayDo, mobileUser } from '@/lib/mobile/page-user'
import { MobileAutoApprove } from './MobileAutoApprove'

// Auto-approve per trade on the phone (tech spec §29, §28.10).

export default async function MobileAutoApprovePage() {
  const me = await mobileUser()
  if (!(await mayDo(me, 'bills.approve'))) {
    return <MobileShell title="Auto-approve" back="/m/bills"><div className="mp-empty">Bills to pay is for admins.</div></MobileShell>
  }
  return (
    <MobileShell title="Auto-approve" back="/m/bills">
      <MobileAutoApprove />
    </MobileShell>
  )
}
