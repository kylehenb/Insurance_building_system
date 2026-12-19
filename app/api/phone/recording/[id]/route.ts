import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { createServiceClient } from '@/lib/supabase/server'
import { phoneAccessDenied } from '@/lib/phone/access'
import { fetchRecording } from '@/lib/phone/twilio'

// GET — a voicemail's audio, fetched from Twilio with the account's details
// (never handed to the browser)
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await phoneAccessDenied(me.tenantId, me.userId)
  if (denied) return denied
  const { id } = await ctx.params
  const { data } = await createServiceClient().from('communications').select('recording_sid').eq('tenant_id', me.tenantId).eq('id', id).maybeSingle()
  if (!data?.recording_sid) return NextResponse.json({ error: 'No recording' }, { status: 404 })
  const res = await fetchRecording(data.recording_sid)
  if (!res.ok || !res.body) return NextResponse.json({ error: 'The recording couldn’t be fetched' }, { status: 502 })
  return new NextResponse(res.body, { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, max-age=3600' } })
}
