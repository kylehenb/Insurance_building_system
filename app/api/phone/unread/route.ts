import { NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { createServiceClient } from '@/lib/supabase/server'
import { permissionLevel } from '@/lib/permissions/resolve'
import { unreadCount } from '@/lib/phone/texts'

// GET — the phone tab's badge: conversations with an unread text, missed call
// or voicemail (0 for anyone without the phone)
export async function GET() {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const db = createServiceClient()
  const [texts, calls] = await Promise.all([permissionLevel(me.tenantId, me.userId, 'send.texts', db), permissionLevel(me.tenantId, me.userId, 'phone.calls', db)])
  if (texts === 'blocked' && calls === 'blocked') return NextResponse.json({ count: 0 })
  return NextResponse.json({ count: await unreadCount(db, me.tenantId).catch(() => 0) })
}
