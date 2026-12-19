import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { mailDb } from '@/lib/mail/sync'
import { BILL_TABS, billTotals, listBills, type BillTab } from '@/lib/bills/list'

// Bills to pay (tech spec §28.6): trade and supplier invoices by tab, with
// the totals at the top. GET ?tab=received&jobId=…

export async function GET(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  const tabParam = req.nextUrl.searchParams.get('tab') ?? 'received'
  const tab: BillTab = (BILL_TABS as readonly string[]).includes(tabParam) ? tabParam as BillTab : 'received'
  const jobId = req.nextUrl.searchParams.get('jobId')
  const db = mailDb()
  const [bills, totals] = await Promise.all([listBills(db, me.tenantId, tab, { jobId }), billTotals(db, me.tenantId)])
  return NextResponse.json({ bills, totals })
}
