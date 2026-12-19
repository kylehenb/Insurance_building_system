import { NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { createServiceClient } from '@/lib/supabase/server'
import { phoneAccessDenied } from '@/lib/phone/access'
import { notifyPhoneUsers, pushConfigured } from '@/lib/phone/push'

// POST — "Send a test notification": one to each of your own devices, so you
// can see texts and calls will reach your phone (locked too) before relying on it.
export async function POST() {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await phoneAccessDenied(me.tenantId, me.userId)
  if (denied) return denied
  if (!pushConfigured()) return NextResponse.json({ error: 'Notifications aren’t set up on the server yet (the VAPID keys).' }, { status: 400 })
  const sent = await notifyPhoneUsers(createServiceClient(), me.tenantId, 'send.texts', {
    title: 'IRC test', body: 'Notifications are working — texts, calls and voicemails will show up like this.', url: '/m/phone', tag: 'phone-test',
  }, me.userId)
  if (!sent) return NextResponse.json({ error: 'No device got it — turn notifications on in the Phone tab on your phone first.' }, { status: 400 })
  return NextResponse.json({ sent })
}
