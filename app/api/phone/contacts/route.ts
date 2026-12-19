import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { createServiceClient } from '@/lib/supabase/server'
import { phoneAccessDenied } from '@/lib/phone/access'
import { findContacts, findMailContacts } from '@/lib/contacts/search'
import { permissionLevel } from '@/lib/permissions/resolve'
import { toE164 } from '@/lib/phone/numbers'

// GET ?q= — people to text or call: the same search as find_contact
// (trades directory, email signatures, insureds on jobs), with a phone only
export async function GET(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await phoneAccessDenied(me.tenantId, me.userId)
  if (denied) return denied
  const q = (req.nextUrl.searchParams.get('q') ?? '').trim()
  if (q.length < 2) return NextResponse.json({ contacts: [] })
  const db = createServiceClient()
  const canSeeMail = (await permissionLevel(me.tenantId, me.userId, 'mail.view', db)) === 'allowed'
  const found = await findContacts(db, me.tenantId, q, { limit: 8, mail: canSeeMail ? findMailContacts : async () => [] })
  const contacts = found.flatMap(c => [c.phone, ...c.other_phones]
    .map(p => toE164(p)).filter((p): p is string => !!p)
    .filter((p, i, all) => all.indexOf(p) === i)
    .map(phone => ({ name: c.name, detail: [c.contact_person && c.contact_person !== c.name ? c.contact_person : null, c.trade, c.jobs.slice(0, 2).join(', ') || null].filter(Boolean).join(' · '), phone })))
  return NextResponse.json({ contacts: contacts.slice(0, 12) })
}
