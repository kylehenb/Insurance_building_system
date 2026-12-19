import { NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { createServiceClient } from '@/lib/supabase/server'
import { recordActivity } from '@/lib/activity/log'
import { connectLine } from '@/lib/phone/setup'

// POST — "Check connection": confirms the Twilio account details work and
// the business number is on the account, and points its texts and calls at
// IRC. Also run on every save of the business number.
export async function POST() {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'settings.edit')
  if (denied) return denied
  const db = createServiceClient()
  const r = await connectLine(db, me.tenantId)
  if (r.ok) await recordActivity({ tenantId: me.tenantId, userId: me.userId, action: 'settings.edit', via: 'app', service: db, summary: 'Connected the business number to IRC' })
  return NextResponse.json(r)
}
