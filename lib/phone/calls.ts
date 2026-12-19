import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { displayPhone, toE164 } from '@/lib/phone/numbers'
import { getLine, ringNumbers, userMobile, webhookUrl, type PhoneLine } from '@/lib/phone/lines'
import { matchPhone } from '@/lib/phone/match'
import { createCall, say, twiml, xmlEscape } from '@/lib/phone/twilio'
import { notifyPhoneUsers } from '@/lib/phone/push'
import { PhoneError } from '@/lib/phone/texts'

// Calls on the business number. Nothing rings inside the web app: calls go
// to people's own mobiles (users.phone), so they ring like any call, locked
// or not, in the car too.
//
//  Incoming: the number's people's phones ring together, showing who's
//  calling; just pick up. After ring_seconds (set shorter than your phone's
//  own voicemail) nobody answering → IRC's voicemail, transcribed. Optional
//  "press 1 to answer" (screen_calls, off by default) also stops a phone's
//  own voicemail taking the call when it's declined, off or out of range.
//
//  Outgoing (startCall): IRC rings your phone; you answer, then it dials
//  them from the business number, so they never see your own. Your own
//  voicemail answering is caught (Twilio's machine detection, or press 1
//  with screen_calls) so it never calls them.
//
// Each call is a communications row (type 'phone', source 'phone') whose
// delivery_status follows it: ringing → answered | missed | voicemail, and
// for outgoing calling-you → answered | no-answer | you-missed.

type Db = SupabaseClient<Database>

export interface StartedCall { id: string; to: string; name: string | null; jobNumber: string | null; yourPhone: string }

export async function startCall(db: Db, p: { tenantId: string; userId: string; to: string; jobId?: string | null }): Promise<StartedCall> {
  const to = toE164(p.to)
  if (!to) throw new PhoneError(`"${p.to}" isn’t a phone number.`)
  const line = await getLine(db, p.tenantId)
  if (!line) throw new PhoneError('There’s no business number set up yet (Phone app → Settings).')
  const mine = await userMobile(db, p.tenantId, p.userId)
  if (!mine) throw new PhoneError('Your own mobile number isn’t saved, so IRC can’t ring you — add it in the Phone app’s Settings.')
  if (mine === to) throw new PhoneError('That’s your own number.')

  const match = await matchPhone(db, p.tenantId, to)
  let jobId = match.jobId
  let jobNumber = match.jobNumber
  if (p.jobId) {
    const { data } = await db.from('jobs').select('job_number').eq('tenant_id', p.tenantId).eq('id', p.jobId).maybeSingle()
    if (!data) throw new PhoneError('That job wasn’t found.')
    jobId = p.jobId
    jobNumber = data.job_number
  }
  const { data: row, error } = await db.from('communications').insert({
    tenant_id: p.tenantId, job_id: jobId, type: 'phone', direction: 'outbound', source: 'phone', persona: 'human',
    contact_type: match.contactType, contact_name: match.name, contact_detail: to, content: 'Outgoing call',
    created_by: p.userId, delivery_status: 'calling-you', read_at: new Date().toISOString(),
  }).select('id').single()
  if (error) throw error
  try {
    const call = await createCall({
      from: line.number, to: mine, timeout: Math.max(10, line.ring_seconds),
      machineDetection: !line.screen_calls,
      url: webhookUrl('voice/bridge', { c: row.id }),
      statusCallback: webhookUrl('voice/status', { c: row.id }),
    })
    await db.from('communications').update({ provider_sid: call.sid }).eq('id', row.id)
  } catch (err) {
    await db.from('communications').update({ delivery_status: 'failed' }).eq('id', row.id)
    throw err
  }
  return { id: row.id, to, name: match.name, jobNumber, yourPhone: mine }
}

// ── What Twilio is told to do (TwiML), step by step ──────────────────────

type CallRow = { id: string; tenant_id: string; contact_detail: string | null; contact_name: string | null; job_id: string | null; delivery_status: string | null }

export async function callRow(db: Db, id: string | null): Promise<CallRow | null> {
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return null
  const { data } = await db.from('communications').select('id, tenant_id, contact_detail, contact_name, job_id, delivery_status').eq('id', id).eq('type', 'phone').maybeSingle()
  return data
}

const whoSays = (c: CallRow) => c.contact_name || (c.contact_detail ? displayPhone(c.contact_detail).split('').join(' ') : 'an unknown number')

/**
 * Outgoing, your phone answered: dial them. If your own voicemail answered
 * (answeredBy from machine detection) hang up; with screen_calls, press 1.
 */
export function bridgeTwiml(call: CallRow, line: PhoneLine, answeredBy?: string | null): string {
  if (answeredBy && /^(machine|fax)/.test(answeredBy)) return twiml('<Hangup/>')
  if (!line.screen_calls) return dialOutTwiml(call, line)
  return twiml(
    `<Gather numDigits="1" timeout="8" action="${xmlEscape(webhookUrl('voice/bridge-go', { c: call.id }))}">${say(`Press 1 to call ${whoSays(call)}.`)}</Gather>` +
    `${say('Call cancelled.')}<Hangup/>`,
  )
}

export function dialOutTwiml(call: CallRow, line: PhoneLine): string {
  if (!call.contact_detail) return twiml(`${say('Sorry, there’s no number to call.')}<Hangup/>`)
  return twiml(
    `${say('Connecting.')}<Dial callerId="${xmlEscape(line.number)}" timeout="40" action="${xmlEscape(webhookUrl('voice/outbound-done', { c: call.id }))}">` +
    `<Number>${xmlEscape(call.contact_detail)}</Number></Dial>`,
  )
}

/** A call to the business number: ring everyone's phones, or straight to voicemail */
export async function incomingCall(db: Db, line: PhoneLine, p: { from: string; sid: string }): Promise<string> {
  const from = toE164(p.from) ?? p.from
  const match = await matchPhone(db, line.tenant_id, from)
  let id: string
  const { data: existing } = await db.from('communications').select('id').eq('tenant_id', line.tenant_id).eq('provider_sid', p.sid).maybeSingle()
  if (existing) {
    id = existing.id
  } else {
    const { data, error } = await db.from('communications').insert({
      tenant_id: line.tenant_id, job_id: match.jobId, type: 'phone', direction: 'inbound', source: 'phone',
      contact_type: match.contactType, contact_name: match.name, contact_detail: from, content: 'Incoming call',
      provider_sid: p.sid, delivery_status: 'ringing', read_at: new Date().toISOString(),
    }).select('id').single()
    if (error) throw error
    id = data.id
  }
  const who = match.name || displayPhone(from)
  // Who's calling, on the lock screen as the phone rings
  await notifyPhoneUsers(db, line.tenant_id, 'phone.calls', {
    title: `Call: ${who}`, body: match.jobNumber ? `${match.jobNumber} — answer on your phone` : 'Answer on your phone',
    url: `/m/phone?c=${encodeURIComponent(from)}`, tag: `c${from}`, urgent: true,
  })

  const phones = await ringNumbers(db, line)
  const call: CallRow = { id, tenant_id: line.tenant_id, contact_detail: from, contact_name: match.name, job_id: match.jobId, delivery_status: 'ringing' }
  if (!phones.length) return voicemailTwiml(call, line)
  const callerId = line.show_caller === 'business' ? line.number : from
  const screen = line.screen_calls ? ` url="${xmlEscape(webhookUrl('voice/screen', { c: id }))}"` : ''
  return twiml(
    `<Dial timeout="${line.ring_seconds}" answerOnBridge="true" callerId="${xmlEscape(callerId)}" action="${xmlEscape(webhookUrl('voice/after-dial', { c: id }))}">` +
    phones.map(n => `<Number${screen}>${xmlEscape(n)}</Number>`).join('') +
    `</Dial>`,
  )
}

/** Played to whoever picks up an incoming call, before it's connected */
export function screenTwiml(call: CallRow): string {
  return twiml(
    `<Gather numDigits="1" timeout="6" action="${xmlEscape(webhookUrl('voice/screen-ok', { c: call.id }))}">${say(`I R C call from ${whoSays(call)}. Press 1 to answer.`)}</Gather><Hangup/>`,
  )
}

export function screenAnswerTwiml(digits: string | null): string {
  // An empty response connects the call; anything else drops this phone, the others keep ringing
  return digits === '1' ? twiml('') : twiml('<Hangup/>')
}

export function voicemailTwiml(call: CallRow, line: PhoneLine): string {
  const greeting = line.voicemail_greeting?.trim() || 'Thanks for calling Insurance Repair Co. Please leave your name, number and job address after the tone, and we’ll get back to you.'
  return twiml(
    `${say(greeting)}<Record maxLength="180" playBeep="true" timeout="6" trim="trim-silence" ` +
    `action="${xmlEscape(webhookUrl('voice/voicemail', { c: call.id }))}" ` +
    `transcribe="true" transcribeCallback="${xmlEscape(webhookUrl('voice/transcription', { c: call.id }))}"/>` +
    `<Hangup/>`,
  )
}

/** The ringing ended: answered, or on to voicemail */
export async function afterDial(db: Db, call: CallRow, line: PhoneLine, p: { status: string | null; seconds: number | null }): Promise<string> {
  if (p.status === 'completed' || p.status === 'answered') {
    await db.from('communications').update({ delivery_status: 'answered', call_seconds: p.seconds, content: 'Incoming call' }).eq('id', call.id)
    return twiml('<Hangup/>')
  }
  await db.from('communications').update({ delivery_status: 'missed', content: 'Missed call', read_at: null }).eq('id', call.id)
  return voicemailTwiml(call, line)
}

export async function voicemailLeft(db: Db, call: CallRow, p: { recordingSid: string | null; seconds: number }): Promise<void> {
  if (!p.recordingSid || p.seconds < 2) {
    await notifyMissed(db, call, null)
    return
  }
  await db.from('communications').update({
    delivery_status: 'voicemail', recording_sid: p.recordingSid, call_seconds: p.seconds, content: 'Voicemail', read_at: null,
  }).eq('id', call.id)
  await notifyMissed(db, call, `Voicemail (${Math.floor(p.seconds / 60)}:${String(p.seconds % 60).padStart(2, '0')}) — tap to listen`)
}

export async function voicemailTranscribed(db: Db, call: CallRow, text: string | null): Promise<void> {
  const clean = text?.trim()
  if (!clean) return
  await db.from('communications').update({ content: `Voicemail: ${clean}` }).eq('id', call.id)
  await notifyMissed(db, call, clean.slice(0, 180))
}

async function notifyMissed(db: Db, call: CallRow, body: string | null): Promise<void> {
  const who = call.contact_name || displayPhone(call.contact_detail)
  await notifyPhoneUsers(db, call.tenant_id, 'phone.calls', {
    title: body ? `Voicemail: ${who}` : `Missed call: ${who}`,
    body: body ?? 'No message left',
    url: `/m/phone?c=${encodeURIComponent(call.contact_detail ?? '')}`,
    tag: `c${call.contact_detail}`,
  })
}

/** Outgoing: the call to them ended */
export async function outboundDone(db: Db, call: CallRow, p: { status: string | null; seconds: number | null }): Promise<string> {
  const answered = p.status === 'completed' || p.status === 'answered'
  await db.from('communications').update({
    delivery_status: answered ? 'answered' : p.status === 'busy' ? 'busy' : 'no-answer',
    call_seconds: answered ? p.seconds : null,
    content: answered ? 'Outgoing call' : 'Outgoing call — no answer',
  }).eq('id', call.id)
  return twiml('<Hangup/>')
}

/** Outgoing: how the call to your own phone went (you didn't answer → say so) */
export async function outboundLegStatus(db: Db, call: CallRow, status: string | null): Promise<void> {
  if (call.delivery_status !== 'calling-you') return
  if (status === 'no-answer' || status === 'busy' || status === 'failed' || status === 'canceled') {
    await db.from('communications').update({ delivery_status: 'you-missed', content: 'Outgoing call — not connected' }).eq('id', call.id)
  } else if (status === 'completed') {
    // Answered but never pressed 1 / never dialled
    await db.from('communications').update({ delivery_status: 'cancelled', content: 'Outgoing call — cancelled' }).eq('id', call.id).eq('delivery_status', 'calling-you')
  }
}
