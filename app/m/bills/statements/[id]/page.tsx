import { MobileShell } from '@/components/mobile/MobileShell'
import { mayDo, mobileUser } from '@/lib/mobile/page-user'
import { MobileStatement } from './MobileStatement'

// One statement on the phone (tech spec §29, §28.11).

type Props = { params: Promise<{ id: string }> }

export default async function MobileStatementPage({ params }: Props) {
  const me = await mobileUser()
  const { id } = await params
  if (!(await mayDo(me, 'bills.approve'))) {
    return <MobileShell title="Statement" back="/m/bills/statements"><div className="mp-empty">Bills to pay is for admins.</div></MobileShell>
  }
  return <MobileShell title="Statement" back="/m/bills/statements"><MobileStatement id={id} /></MobileShell>
}
