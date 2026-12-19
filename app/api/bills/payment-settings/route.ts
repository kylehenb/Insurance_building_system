import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { loadPaymentSettings, RunError, savePaymentSettings } from '@/lib/bills/runs'

// The NAB direct entry details the ABA file needs (tech spec §28.9): the
// APCA user ID and name NAB gives, the account paid from, and whether NAB
// wants a balancing debit line. GET (prefilled from the company's own bank
// details until saved); POST saves.

export async function GET() {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.pay')
  if (denied) return denied
  return NextResponse.json({ settings: await loadPaymentSettings(mailDb(), me.tenantId) })
}

export async function POST(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.pay')
  if (denied) return denied
  let body: Record<string, unknown>
  try {
    body = await req.json() as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  try {
    const settings = await savePaymentSettings(mailDb(), me.tenantId, me.userId, body)
    await recordOperation({ tenantId: me.tenantId, userId: me.userId, action: 'bills.pay', operation: 'payment_run.act', payload: { action: 'settings', settings: { apca_id: settings.apca_id, self_balancing: settings.self_balancing } } })
    return NextResponse.json({ settings: { ...settings, saved: true } })
  } catch (err) {
    if (err instanceof RunError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}
