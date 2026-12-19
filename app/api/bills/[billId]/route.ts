import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { permissionLevel } from '@/lib/permissions/resolve'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { getBillDetail } from '@/lib/bills/list'
import { approveBill, BillError, declineBill, declineDraft, editBill, holdBill, loadBill, reopenBill, setBillMatch } from '@/lib/bills/decide'
import { findSupport } from '@/lib/bills/support'
import { workOrderAllocation } from '@/lib/bills/checks'
import { OVER_ALLOCATION_REASONS, type OverAllocationReason } from '@/lib/bills/types'
import type { OperationPayload } from '@/lib/approvals/operations'

// One bill: GET its full detail for the approval panel; POST what the owner
// does with it — { action: 'approve' | 'decline' | 'edit' | 'match' | 'hold'
// | 'reopen' | 'support' | 'decline_draft', … }. Each action is the shared
// function in lib/bills/decide.ts.

type Params = { params: Promise<{ billId: string }> }

export async function GET(_req: NextRequest, { params }: Params) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  const { billId } = await params
  const showBank = (await permissionLevel(me.tenantId, me.userId, 'bills.bank_details')) === 'allowed'
  const detail = await getBillDetail(mailDb(), me.tenantId, billId, { showBank })
  if (!detail) return NextResponse.json({ error: 'That invoice wasn\'t found.' }, { status: 404 })
  if (!showBank) detail.bill.bank_account_number = detail.bill.bank_account_number ? `…${detail.bill.bank_account_number.slice(-4)}` : null
  return NextResponse.json({ ...detail, showBank })
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

export async function POST(req: NextRequest, { params }: Params) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  const { billId } = await params
  let body: Record<string, unknown>
  try {
    body = await req.json() as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const db = mailDb()
  const base = { tenantId: me.tenantId, userId: me.userId, billId }

  try {
    let payload: OperationPayload<'bill.decide'> | null = null
    let result
    switch (body.action) {
      case 'approve': {
        const reason = str(body.overAllocationReason)
        const overAllocationReason = reason && (OVER_ALLOCATION_REASONS as readonly string[]).includes(reason) ? reason as OverAllocationReason : null
        const acknowledged = Array.isArray(body.acknowledged) ? body.acknowledged.filter((a): a is string => typeof a === 'string') : []
        payload = { billId, decision: 'approve', overAllocationReason, note: str(body.note), acknowledged }
        result = await approveBill(db, { ...base, overAllocationReason, note: str(body.note), acknowledged })
        break
      }
      case 'decline': {
        const reason = str(body.reason)
        if (!reason) return NextResponse.json({ error: 'Say why it\'s declined.' }, { status: 400 })
        payload = { billId, decision: 'decline', reason, note: str(body.note) }
        result = await declineBill(db, { ...base, reason, note: str(body.note) })
        break
      }
      case 'edit': {
        const edit = body.edit && typeof body.edit === 'object' ? body.edit as Record<string, unknown> : {}
        payload = { billId, decision: 'edit', edit }
        result = await editBill(db, { ...base, edit })
        break
      }
      case 'match': {
        let jobId = str(body.jobId)
        // A job typed by its number (a supplier's bill, or a job the trade has no work order on)
        const jobNumber = str(body.jobNumber)
        if (!jobId && jobNumber) {
          const { data: job } = await db.from('jobs').select('id').eq('tenant_id', me.tenantId).ilike('job_number', jobNumber.replace(/[%_]/g, '')).maybeSingle()
          if (!job) return NextResponse.json({ error: `No job ${jobNumber} was found.` }, { status: 404 })
          jobId = job.id as string
        }
        const workOrderId = str(body.workOrderId)
        const tradeId = body.tradeId === undefined ? undefined : str(body.tradeId)
        payload = { billId, decision: 'match', jobId, workOrderId, tradeId }
        result = await setBillMatch(db, { ...base, jobId, workOrderId, tradeId })
        break
      }
      case 'hold': {
        const onHold = body.onHold === true
        payload = { billId, decision: 'hold', onHold, note: str(body.note) }
        result = await holdBill(db, { ...base, onHold, note: str(body.note) })
        break
      }
      case 'reopen': {
        payload = { billId, decision: 'reopen' }
        result = await reopenBill(db, { ...base, reason: str(body.note) })
        break
      }
      case 'support': {
        // What on the job agreed to more: looked for once, kept on the bill (refresh: true looks again)
        const bill = await loadBill(db, me.tenantId, billId)
        if (bill.support && body.refresh !== true) return NextResponse.json({ support: bill.support })
        const over = bill.flags.find(f => f.code === 'over_allocation')
        const alloc = bill.work_order_id ? await workOrderAllocation(db, me.tenantId, bill.work_order_id) : { allocation: null }
        const { data: trade } = bill.trade_id ? await db.from('trades').select('business_name, contact_email').eq('tenant_id', me.tenantId).eq('id', bill.trade_id).maybeSingle() : { data: null }
        const support = await findSupport(db, bill, {
          allocation: alloc.allocation, over: (over?.detail?.over as number | undefined) ?? null,
          tradeName: (trade?.business_name as string | undefined) ?? null, tradeEmail: (trade?.contact_email as string | undefined) ?? null,
        })
        return NextResponse.json({ support })
      }
      case 'decline_draft': {
        // The words for the email to the trade, for the owner to change before sending it
        const bill = await loadBill(db, me.tenantId, billId)
        const reason = str(body.reason) ?? 'Other'
        const { data: job } = bill.job_id ? await db.from('jobs').select('job_number, property_address').eq('id', bill.job_id).maybeSingle() : { data: null }
        const alloc = bill.work_order_id ? await workOrderAllocation(db, me.tenantId, bill.work_order_id) : { allocation: null }
        return NextResponse.json({ draft: declineDraft(bill, reason, { allocation: alloc.allocation, jobNumber: job?.job_number as string | undefined, address: job?.property_address as string | undefined }) })
      }
      default:
        return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }
    if (payload) {
      await recordOperation({ tenantId: me.tenantId, userId: me.userId, action: 'bills.approve', operation: 'bill.decide', payload, facts: { bill_id: billId, decision: payload.decision } })
    }
    return NextResponse.json({ bill: result })
  } catch (err) {
    if (err instanceof BillError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}
