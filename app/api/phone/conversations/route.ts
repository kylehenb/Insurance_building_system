import { NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { createServiceClient } from '@/lib/supabase/server'
import { phoneAccessDenied } from '@/lib/phone/access'
import { listConversations } from '@/lib/phone/texts'
import { getLine } from '@/lib/phone/lines'
import { displayPhone } from '@/lib/phone/numbers'
import { permissionLevel } from '@/lib/permissions/resolve'

// GET — the Phone app's list: everyone texted or called, latest first, and
// what the app can do (the business number, whether you can text / call).
export async function GET() {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await phoneAccessDenied(me.tenantId, me.userId)
  if (denied) return denied
  const db = createServiceClient()
  const [conversations, line, texts, calls, mine] = await Promise.all([
    listConversations(db, me.tenantId),
    getLine(db, me.tenantId),
    permissionLevel(me.tenantId, me.userId, 'send.texts', db),
    permissionLevel(me.tenantId, me.userId, 'phone.calls', db),
    db.from('users').select('phone').eq('id', me.userId).maybeSingle(),
  ])
  return NextResponse.json({
    conversations,
    line: line ? { number: line.number, display: displayPhone(line.number) } : null,
    canText: texts, canCall: calls !== 'blocked', hasOwnPhone: !!mine.data?.phone,
  })
}
