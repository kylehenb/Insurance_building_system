import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { appBaseUrl, getLine, lineForNumber } from '@/lib/phone/lines'
import { twiml, say, validTwilioSignature } from '@/lib/phone/twilio'
import { receiveText, updateTextStatus } from '@/lib/phone/texts'
import {
  afterDial, bridgeTwiml, callRow, dialOutTwiml, incomingCall, outboundDone, outboundLegStatus,
  screenAnswerTwiml, screenTwiml, voicemailLeft, voicemailTranscribed,
} from '@/lib/phone/calls'
import { logError } from '@/lib/health/errors'

// Twilio's webhooks for the business number (tech spec §30, lib/phone).
// Public (proxy.ts lets /api/webhooks/ through): every request must carry
// Twilio's signature over this exact URL, worked out on NEXT_PUBLIC_APP_URL.
//
// Set on the number in Twilio (Phone Numbers → the number → Configure):
//   A message comes in → POST {APP_URL}/api/webhooks/twilio/sms
//   A call comes in    → POST {APP_URL}/api/webhooks/twilio/voice
// The rest are URLs IRC hands Twilio itself (lib/phone/calls.ts):
//   sms/status, voice/screen, voice/screen-ok, voice/after-dial,
//   voice/voicemail, voice/transcription, voice/bridge, voice/bridge-go,
//   voice/outbound-done, voice/status

export const maxDuration = 30

const xml = (body: string) => new NextResponse(body, { headers: { 'Content-Type': 'text/xml; charset=utf-8' } })
const empty = () => xml(twiml(''))
const int = (v: string | undefined) => (v && /^\d+$/.test(v) ? Number(v) : null)

export async function POST(req: NextRequest, ctx: { params: Promise<{ step: string[] }> }) {
  const step = (await ctx.params).step.join('/')
  const form = await req.formData().catch(() => null)
  const p: Record<string, string> = {}
  form?.forEach((v, k) => { if (typeof v === 'string') p[k] = v })

  const url = `${appBaseUrl()}${req.nextUrl.pathname}${req.nextUrl.search}`
  if (!validTwilioSignature(url, p, req.headers.get('x-twilio-signature'))) {
    return NextResponse.json({ error: 'Bad signature' }, { status: 403 })
  }

  const db = createServiceClient()
  const callId = req.nextUrl.searchParams.get('c')
  try {
    switch (step) {
      case 'sms': {
        const line = await lineForNumber(db, p.To)
        if (!line) return empty()
        await receiveText(db, line, { from: p.From ?? '', body: p.Body ?? '', sid: p.MessageSid ?? p.SmsSid ?? '', media: int(p.NumMedia) ?? 0 })
        return empty()
      }
      case 'sms/status':
        if (p.MessageSid && p.MessageStatus) await updateTextStatus(db, p.MessageSid, p.MessageStatus, p.ErrorCode ?? null)
        return NextResponse.json({ ok: true })

      case 'voice': {
        const line = await lineForNumber(db, p.To)
        if (!line) return xml(twiml(`${say('Sorry, this number isn’t taking calls.')}<Hangup/>`))
        return xml(await incomingCall(db, line, { from: p.From ?? '', sid: p.CallSid ?? '' }))
      }
    }

    // The rest belong to one call (c=)
    const call = await callRow(db, callId)
    if (!call) return xml(twiml('<Hangup/>'))
    const line = await getLine(db, call.tenant_id)
    if (!line) return xml(twiml('<Hangup/>'))

    switch (step) {
      case 'voice/screen': return xml(screenTwiml(call))
      case 'voice/screen-ok': return xml(screenAnswerTwiml(p.Digits ?? null))
      case 'voice/after-dial': return xml(await afterDial(db, call, line, { status: p.DialCallStatus ?? null, seconds: int(p.DialCallDuration) }))
      case 'voice/voicemail':
        await voicemailLeft(db, call, { recordingSid: p.RecordingSid ?? null, seconds: int(p.RecordingDuration) ?? 0 })
        return xml(twiml('<Hangup/>'))
      case 'voice/transcription':
        if (p.TranscriptionStatus === 'completed') await voicemailTranscribed(db, call, p.TranscriptionText ?? null)
        return NextResponse.json({ ok: true })
      case 'voice/bridge':
        if (p.AnsweredBy && /^(machine|fax)/.test(p.AnsweredBy)) await db.from('communications').update({ delivery_status: 'you-missed', content: 'Outgoing call — your voicemail answered, not connected' }).eq('id', call.id)
        return xml(bridgeTwiml(call, line, p.AnsweredBy ?? null))
      case 'voice/bridge-go':
        if (p.Digits !== '1') return xml(twiml(`${say('Call cancelled.')}<Hangup/>`))
        await db.from('communications').update({ delivery_status: 'dialling' }).eq('id', call.id)
        return xml(dialOutTwiml(call, line))
      case 'voice/outbound-done': return xml(await outboundDone(db, call, { status: p.DialCallStatus ?? null, seconds: int(p.DialCallDuration) }))
      case 'voice/status':
        await outboundLegStatus(db, call, p.CallStatus ?? null)
        return NextResponse.json({ ok: true })
    }
    return NextResponse.json({ error: 'Unknown step' }, { status: 404 })
  } catch (err) {
    await logError('phone-webhook', err, { detail: { step, call: callId } })
    // A caller still hears something sensible
    return step.startsWith('voice') ? xml(twiml(`${say('Sorry, something went wrong. Please try again shortly.')}<Hangup/>`)) : empty()
  }
}
