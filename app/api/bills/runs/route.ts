import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { createRun, listRuns, loadPaymentSettings, runCandidates, RunError } from '@/lib/bills/runs'
import { perthDay } from '@/lib/bills/dates'

// Payment runs (tech spec §28.9), owner only: GET the runs, what could go in
// a new one (?payDate=YYYY-MM-DD) and whether the payment settings are filled
// in; POST { payDate, billIds, note? } makes a draft run.

export async function GET(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.pay')
  if (denied) return denied
  const asked = req.nextUrl.searchParams.get('payDate')
  const payDate = asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : perthDay(new Date())
  const db = mailDb()
  const [runs, candidates, settings] = await Promise.all([listRuns(db, me.tenantId), runCandidates(db, me.tenantId, payDate), loadPaymentSettings(db, me.tenantId)])
  return NextResponse.json({ runs, candidates, payDate, settingsSaved: settings.saved })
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
  const payDate = typeof body.payDate === 'string' ? body.payDate : ''
  const billIds = Array.isArray(body.billIds) ? body.billIds.filter((b): b is string => typeof b === 'string') : []
  const note = typeof body.note === 'string' ? body.note : null
  try {
    const result = await createRun(mailDb(), { tenantId: me.tenantId, userId: me.userId, payDate, billIds, note })
    await recordOperation({
      tenantId: me.tenantId, userId: me.userId, action: 'bills.pay', operation: 'payment_run.act',
      payload: { action: 'create', payDate, billIds: billIds.filter(id => !result.skipped.some(s => s.bill_id === id)), note },
      facts: { run_id: result.run.id, run_number: result.run.run_number, total: result.run.total },
    })
    return NextResponse.json(result)
  } catch (err) {
    if (err instanceof RunError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}
