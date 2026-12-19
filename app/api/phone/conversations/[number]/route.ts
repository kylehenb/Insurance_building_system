import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { createServiceClient } from '@/lib/supabase/server'
import { phoneAccessDenied } from '@/lib/phone/access'
import { PhoneError, getConversation, markConversationRead } from '@/lib/phone/texts'

// GET — one person's texts and calls, oldest first. Opening it reads them
// (?peek=1 doesn't).
export async function GET(req: NextRequest, ctx: { params: Promise<{ number: string }> }) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await phoneAccessDenied(me.tenantId, me.userId)
  if (denied) return denied
  const db = createServiceClient()
  try {
    const conv = await getConversation(db, me.tenantId, decodeURIComponent((await ctx.params).number))
    if (req.nextUrl.searchParams.get('peek') !== '1') await markConversationRead(db, me.tenantId, conv.number)
    return NextResponse.json(conv)
  } catch (err) {
    if (err instanceof PhoneError) return NextResponse.json({ error: err.message }, { status: 400 })
    throw err
  }
}
