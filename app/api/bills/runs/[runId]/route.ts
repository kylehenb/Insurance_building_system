import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { permissionLevel } from '@/lib/permissions/resolve'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { cancelRun, getRun, markRunPaid, removeLine, RunError } from '@/lib/bills/runs'
import { sendRemittances } from '@/lib/bills/remittance'
import type { OperationPayload } from '@/lib/approvals/operations'

// One payment run (tech spec §28.9): GET its lines; POST { action:
// 'remove_line' (lineId) | 'mark_paid' (paidDate) | 'cancel' | 'remittances'
// (lineId? — one trade, or every one not sent) }. The ABA file is its own
// route (./aba).

export const maxDuration = 300

type Params = { params: Promise<{ runId: string }> }

export async function GET(_req: NextRequest, { params }: Params) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.pay')
  if (denied) return denied
  const { runId } = await params
  try {
    const detail = await getRun(mailDb(), me.tenantId, runId)
    const canRemit = (await permissionLevel(me.tenantId, me.userId, 'bills.remittance')) === 'allowed'
    return NextResponse.json({ ...detail, canRemit })
  } catch (err) {
    if (err instanceof RunError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

export async function POST(req: NextRequest, { params }: Params) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const { runId } = await params
  let body: Record<string, unknown>
  try {
    body = await req.json() as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const db = mailDb()
  try {
    if (body.action === 'remittances') {
      const denied = await permissionDenied(me.tenantId, me.userId, 'bills.remittance')
      if (denied) return denied
      const lineId = str(body.lineId)
      const results = await sendRemittances(db, { tenantId: me.tenantId, userId: me.userId, runId, lineId })
      const sent = results.filter(r => r.status === 'sent').length
      if (sent) {
        await recordOperation({
          tenantId: me.tenantId, userId: me.userId, action: 'bills.remittance', operation: 'remittance.send',
          payload: { runId, lineId }, facts: { run_id: runId, sent, trades: results.filter(r => r.status === 'sent').map(r => r.trade_name).join(', ') },
        })
      }
      return NextResponse.json({ results })
    }

    const denied = await permissionDenied(me.tenantId, me.userId, 'bills.pay')
    if (denied) return denied
    let payload: OperationPayload<'payment_run.act'>
    let run
    switch (body.action) {
      case 'remove_line': {
        const lineId = str(body.lineId)
        if (!lineId) return NextResponse.json({ error: 'Which payment?' }, { status: 400 })
        payload = { action: 'remove_line', runId, lineId }
        run = await removeLine(db, { tenantId: me.tenantId, runId, lineId })
        break
      }
      case 'mark_paid': {
        const paidDate = str(body.paidDate) ?? ''
        payload = { action: 'mark_paid', runId, paidDate }
        run = await markRunPaid(db, { tenantId: me.tenantId, userId: me.userId, runId, paidDate })
        break
      }
      case 'cancel':
        payload = { action: 'cancel', runId }
        run = await cancelRun(db, { tenantId: me.tenantId, userId: me.userId, runId })
        break
      default:
        return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }
    await recordOperation({ tenantId: me.tenantId, userId: me.userId, action: 'bills.pay', operation: 'payment_run.act', payload, facts: { run_id: runId, run_number: run.run_number, status: run.status } })
    return NextResponse.json({ run })
  } catch (err) {
    if (err instanceof RunError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}
