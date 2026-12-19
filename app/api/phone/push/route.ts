import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { createServiceClient } from '@/lib/supabase/server'
import { phoneAccessDenied } from '@/lib/phone/access'
import { removeSubscription, saveSubscription } from '@/lib/phone/push'

// POST { endpoint, keys: { p256dh, auth } } — this device wants notifications
// DELETE { endpoint } — it doesn't any more
export async function POST(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await phoneAccessDenied(me.tenantId, me.userId)
  if (denied) return denied
  const b = await req.json().catch(() => null) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null
  const endpoint = typeof b?.endpoint === 'string' ? b.endpoint : ''
  const p256dh = typeof b?.keys?.p256dh === 'string' ? b.keys.p256dh : ''
  const auth = typeof b?.keys?.auth === 'string' ? b.keys.auth : ''
  if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) return NextResponse.json({ error: 'Not a push subscription' }, { status: 400 })
  await saveSubscription(createServiceClient(), { tenantId: me.tenantId, userId: me.userId, endpoint, p256dh, auth, userAgent: req.headers.get('user-agent') })
  return NextResponse.json({ ok: true })
}

export async function DELETE(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const b = await req.json().catch(() => null) as { endpoint?: unknown } | null
  if (typeof b?.endpoint === 'string') await removeSubscription(createServiceClient(), me.tenantId, me.userId, b.endpoint)
  return NextResponse.json({ ok: true })
}
