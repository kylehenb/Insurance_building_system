import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { createServiceClient } from '@/lib/supabase/server'
import { recordActivity } from '@/lib/activity/log'
import { startCall } from '@/lib/phone/calls'
import { PhoneError } from '@/lib/phone/texts'
import { displayPhone } from '@/lib/phone/numbers'
import { PhoneNotConfiguredError, TwilioError } from '@/lib/phone/twilio'
import { logError } from '@/lib/health/errors'

// POST { to, job_id? } — "Call": IRC rings your own phone, then connects you
// to them from the business number. Nothing to queue for approval (a call
// can't wait), so it's allowed or not.
export async function POST(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const b = await req.json().catch(() => null) as { to?: unknown; job_id?: unknown } | null
  const to = typeof b?.to === 'string' ? b.to.trim() : ''
  const jobId = typeof b?.job_id === 'string' && b.job_id ? b.job_id : null
  if (!to) return NextResponse.json({ error: 'A number to call is needed' }, { status: 400 })

  const denied = await permissionDenied(me.tenantId, me.userId, 'phone.calls')
  if (denied) return denied

  const service = createServiceClient()
  try {
    const call = await startCall(service, { tenantId: me.tenantId, userId: me.userId, to, jobId })
    await recordActivity({
      tenantId: me.tenantId, userId: me.userId, action: 'phone.calls', via: 'app', service, jobId: jobId,
      summary: `Called ${call.name || displayPhone(call.to)}`, event: 'call_phone', facts: { to: call.to, job_number: call.jobNumber },
    })
    return NextResponse.json(call)
  } catch (err) {
    if (err instanceof PhoneError || err instanceof PhoneNotConfiguredError || err instanceof TwilioError) {
      return NextResponse.json({ error: err.message }, { status: 400 })
    }
    await logError('phone-start-call', err, { tenantId: me.tenantId })
    return NextResponse.json({ error: 'The call couldn’t be started' }, { status: 500 })
  }
}
