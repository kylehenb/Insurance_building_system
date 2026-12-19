import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionGate } from '@/lib/permissions/http'
import { createServiceClient } from '@/lib/supabase/server'
import { recordOperation } from '@/lib/activity/log'
import { PhoneError, sendText } from '@/lib/phone/texts'
import { PhoneNotConfiguredError, TwilioError } from '@/lib/phone/twilio'
import { logError } from '@/lib/health/errors'

// POST { to, body, job_id?, name? } — a text from the business number (the
// Phone app's Send). At "needs approval" it waits for an admin (text.send).
export async function POST(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const b = await req.json().catch(() => null) as { to?: unknown; body?: unknown; job_id?: unknown; name?: unknown } | null
  const to = typeof b?.to === 'string' ? b.to.trim() : ''
  const body = typeof b?.body === 'string' ? b.body : ''
  const jobId = typeof b?.job_id === 'string' && b.job_id ? b.job_id : null
  const name = typeof b?.name === 'string' && b.name.trim() ? b.name.trim() : null
  if (!to || !body.trim()) return NextResponse.json({ error: 'A number and a message are needed' }, { status: 400 })

  const payload = { to, body, jobId, name }
  const gate = await permissionGate(me.tenantId, me.userId, 'send.texts', { operation: 'text.send', payload })
  if (gate) return gate

  const service = createServiceClient()
  try {
    const sent = await sendText(service, { tenantId: me.tenantId, userId: me.userId, to, body, jobId, name })
    await recordOperation({
      tenantId: me.tenantId, userId: me.userId, action: 'send.texts', operation: 'text.send', payload: { ...payload, jobId: sent.jobId },
      event: 'send_text', facts: { to: sent.to, job_number: sent.jobNumber, body }, service,
    })
    return NextResponse.json(sent)
  } catch (err) {
    if (err instanceof PhoneError || err instanceof PhoneNotConfiguredError || err instanceof TwilioError) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    await logError('phone-send-text', err, { tenantId: me.tenantId })
    return NextResponse.json({ error: 'The text couldn’t be sent' }, { status: 500 })
  }
}
