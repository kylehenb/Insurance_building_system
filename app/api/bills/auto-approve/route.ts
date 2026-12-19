import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { dismissAutoApproveSuggestion, listTradeAutoApprove, setTradeAutoApprove } from '@/lib/bills/auto-approve'

// Auto-approve per trade (tech spec §28.10), for whoever approves invoices:
// GET every trade that has sent invoices with its switch and track record;
// POST { tradeId, enabled } switches it, { tradeId, action: 'dismiss' } is
// "Not now" on the suggestion.

export async function GET() {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  return NextResponse.json({ trades: await listTradeAutoApprove(mailDb(), me.tenantId) })
}

export async function POST(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  const body = await req.json().catch(() => null) as { tradeId?: unknown; enabled?: unknown; action?: unknown } | null
  const tradeId = typeof body?.tradeId === 'string' ? body.tradeId : ''
  if (!tradeId) return NextResponse.json({ error: 'Which trade?' }, { status: 400 })
  const db = mailDb()
  if (body?.action === 'dismiss') {
    await dismissAutoApproveSuggestion(db, { tenantId: me.tenantId, tradeId })
    return NextResponse.json({ ok: true })
  }
  if (typeof body?.enabled !== 'boolean') return NextResponse.json({ error: 'On or off?' }, { status: 400 })
  try {
    await setTradeAutoApprove(db, { tenantId: me.tenantId, userId: me.userId, tradeId, enabled: body.enabled })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 400 })
  }
  await recordOperation({ tenantId: me.tenantId, userId: me.userId, action: 'bills.approve', operation: 'bill.auto_approve', payload: { tradeId, enabled: body.enabled }, facts: { trade_id: tradeId, enabled: body.enabled } })
  return NextResponse.json({ ok: true })
}
