import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { permissionLevel } from '@/lib/permissions/resolve'
import { mailDb } from '@/lib/mail/sync'
import { jobCosts, JobCostsError } from '@/lib/bills/costs'
import { listBills } from '@/lib/bills/list'

// The job's costs and margin (tech spec §28.7) for the Job Budget tab and the
// phone's job page: money in, each work order's allocation against its
// bills, expected and actual margin. Needs financials.view; the job's bills
// themselves come too for anyone who may see Bills to pay.

type Params = { params: Promise<{ jobId: string }> }

export async function GET(_req: NextRequest, { params }: Params) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'financials.view')
  if (denied) return denied
  const { jobId } = await params
  const db = mailDb()
  try {
    const [costs, canBills] = await Promise.all([
      jobCosts(db, me.tenantId, jobId),
      permissionLevel(me.tenantId, me.userId, 'bills.approve').then(l => l === 'allowed'),
    ])
    const bills = canBills ? await listBills(db, me.tenantId, 'all', { jobId }) : null
    return NextResponse.json({ costs, bills })
  } catch (err) {
    if (err instanceof JobCostsError) return NextResponse.json({ error: err.message }, { status: 404 })
    throw err
  }
}
