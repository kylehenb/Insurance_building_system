import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { permissionLevel } from '@/lib/permissions/resolve'
import { createServiceClient } from '@/lib/supabase/server'
import { recordActivity } from '@/lib/activity/log'
import { getLine } from '@/lib/phone/lines'
import { displayPhone, toE164 } from '@/lib/phone/numbers'
import { phoneConfigured } from '@/lib/phone/twilio'
import { pushConfigured } from '@/lib/phone/push'
import { phoneAccessDenied } from '@/lib/phone/access'
import { connectLine, setupChecklist, type ConnectResult } from '@/lib/phone/setup'

// Settings → Phone: the business number and how calls ring (settings.edit),
// and your own mobile — where your calls ring (anyone who uses the phone).

export async function GET() {
  return settings()
}

async function settings(connect?: ConnectResult) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const db = createServiceClient()
  const [line, users, canEdit, setup] = await Promise.all([
    getLine(db, me.tenantId),
    db.from('users').select('id, name, phone').eq('tenant_id', me.tenantId).order('name'),
    permissionLevel(me.tenantId, me.userId, 'settings.edit', db),
    setupChecklist(db, me.tenantId, me.userId),
  ])
  return NextResponse.json({
    line, setup, connect: connect ?? null, canEdit: canEdit === 'allowed', twilioReady: phoneConfigured(), pushReady: pushConfigured(),
    users: (users.data ?? []).map(u => ({ id: u.id, name: u.name, phone: u.phone ? displayPhone(toE164(u.phone) ?? u.phone) : null, me: u.id === me.userId })),
  })
}

type Body = {
  my_phone?: unknown
  line?: {
    number?: unknown; label?: unknown; ring_user_ids?: unknown; ring_seconds?: unknown; screen_calls?: unknown
    show_caller?: unknown; voicemail_greeting?: unknown; unread_email_minutes?: unknown; unread_email_to?: unknown
  }
}

export async function PATCH(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const b = await req.json().catch(() => null) as Body | null
  if (!b) return NextResponse.json({ error: 'Nothing to save' }, { status: 400 })
  const db = createServiceClient()

  if (b.my_phone !== undefined) {
    const denied = await phoneAccessDenied(me.tenantId, me.userId)
    if (denied) return denied
    const raw = typeof b.my_phone === 'string' ? b.my_phone.trim() : ''
    const phone = raw ? toE164(raw) : null
    if (raw && !phone) return NextResponse.json({ error: `"${raw}" isn’t a phone number` }, { status: 400 })
    const { error } = await db.from('users').update({ phone: phone ? displayPhone(phone) : null }).eq('tenant_id', me.tenantId).eq('id', me.userId)
    if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  }

  if (b.line) {
    const denied = await permissionDenied(me.tenantId, me.userId, 'settings.edit')
    if (denied) return denied
    const l = b.line
    const number = toE164(typeof l.number === 'string' ? l.number : '')
    if (!number) return NextResponse.json({ error: 'The business number isn’t a phone number' }, { status: 400 })
    const { data: users } = await db.from('users').select('id').eq('tenant_id', me.tenantId)
    const ours = new Set((users ?? []).map(u => u.id))
    const ring = Array.isArray(l.ring_user_ids) ? l.ring_user_ids.filter((x): x is string => typeof x === 'string' && ours.has(x)) : []
    const seconds = Number(l.ring_seconds)
    const minutes = Number(l.unread_email_minutes)
    const row = {
      tenant_id: me.tenantId, number,
      label: typeof l.label === 'string' ? l.label.trim() || null : null,
      ring_user_ids: ring,
      ring_seconds: Number.isFinite(seconds) ? Math.min(60, Math.max(5, Math.round(seconds))) : 15,
      screen_calls: l.screen_calls === true,
      show_caller: l.show_caller === 'business' ? 'business' : 'caller',
      voicemail_greeting: typeof l.voicemail_greeting === 'string' ? l.voicemail_greeting.trim().slice(0, 500) || null : null,
      unread_email_minutes: Number.isFinite(minutes) ? Math.max(0, Math.round(minutes)) : 20,
      unread_email_to: typeof l.unread_email_to === 'string' ? l.unread_email_to.trim() || null : null,
      updated_at: new Date().toISOString(),
    }
    const existing = await getLine(db, me.tenantId)
    const { error } = existing
      ? await db.from('phone_lines').update(row).eq('id', existing.id).eq('tenant_id', me.tenantId)
      : await db.from('phone_lines').insert(row)
    if (error) {
      const taken = error.code === '23505'
      return NextResponse.json({ error: taken ? 'That number is already set up' : error.message }, { status: taken ? 409 : 500 })
    }
    await recordActivity({ tenantId: me.tenantId, userId: me.userId, action: 'settings.edit', via: 'app', service: db, summary: `Changed the business phone settings (${displayPhone(number)})` })
    // Once Twilio is set up, saving the number also connects it to IRC
    if (phoneConfigured()) return settings(await connectLine(db, me.tenantId))
  }
  return settings()
}
