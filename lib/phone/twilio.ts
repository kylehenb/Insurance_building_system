import { createHmac, timingSafeEqual } from 'crypto'

// Twilio, the carrier behind the business number: its REST API (texts,
// calls, voicemail audio) over plain fetch, the check that a webhook really
// came from Twilio, and TwiML — the XML a call webhook answers with.
//
// Env: TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN. Without them nothing is sent
// and phoneConfigured() is false (the app says the phone isn't set up yet).

const API = 'https://api.twilio.com/2010-04-01'

export class PhoneNotConfiguredError extends Error {
  constructor() {
    super('The business phone isn’t set up yet — add the Twilio account details (Phone app → Settings).')
    this.name = 'PhoneNotConfiguredError'
  }
}

/** A refusal from Twilio, in words a person can act on */
export class TwilioError extends Error {
  constructor(message: string, readonly code: number | null, readonly status: number) {
    super(message)
    this.name = 'TwilioError'
  }
}

export function phoneConfigured(): boolean {
  return !!(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN)
}

function credentials(): { sid: string; token: string } {
  const sid = process.env.TWILIO_ACCOUNT_SID
  const token = process.env.TWILIO_AUTH_TOKEN
  if (!sid || !token) throw new PhoneNotConfiguredError()
  return { sid, token }
}

function authHeader(sid: string, token: string): string {
  return `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`
}

// Twilio error codes people hit, said plainly
const KNOWN: Record<number, string> = {
  21211: 'That phone number isn’t valid.',
  21408: 'Texts to that country aren’t turned on for this account.',
  21610: 'That person has replied STOP, so texts to them are blocked until they text START.',
  21614: 'That number can’t get texts (it’s probably a landline).',
  21606: 'The business number can’t send texts.',
  20003: 'Twilio refused the account details — check them in the Phone app’s Settings.',
}

async function post<T>(path: string, form: Record<string, string | undefined>): Promise<T> {
  const { sid, token } = credentials()
  const body = new URLSearchParams()
  for (const [k, v] of Object.entries(form)) if (v !== undefined) body.append(k, v)
  const res = await fetch(`${API}/Accounts/${sid}${path}`, {
    method: 'POST',
    headers: { Authorization: authHeader(sid, token), 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  const json = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok) {
    const code = typeof json.code === 'number' ? json.code : null
    const message = (code && KNOWN[code]) || (typeof json.message === 'string' ? json.message : `Twilio answered ${res.status}`)
    throw new TwilioError(message, code, res.status)
  }
  return json as T
}

async function get<T>(path: string): Promise<T> {
  const { sid, token } = credentials()
  const res = await fetch(`${API}/Accounts/${sid}${path}`, { headers: { Authorization: authHeader(sid, token) } })
  const json = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok) {
    const code = typeof json.code === 'number' ? json.code : null
    throw new TwilioError((code && KNOWN[code]) || (typeof json.message === 'string' ? json.message : `Twilio answered ${res.status}`), code, res.status)
  }
  return json as T
}

export interface NumberHookup {
  /** The number is on the Twilio account */
  found: boolean
  /** Its texts and calls now come to IRC */
  connected: boolean
  canText: boolean
  canCall: boolean
}

/**
 * Points the number's incoming texts and calls at IRC (its SmsUrl and
 * VoiceUrl on the Twilio account), so nothing needs setting in Twilio's
 * console. Safe to run again: it only writes when something differs.
 */
export async function connectNumber(number: string, urls: { sms: string; voice: string }): Promise<NumberHookup> {
  type Num = { sid: string; sms_url: string | null; voice_url: string | null; capabilities?: { sms?: boolean; voice?: boolean } }
  const list = await get<{ incoming_phone_numbers?: Num[] }>(`/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(number)}`)
  const n = list.incoming_phone_numbers?.[0]
  if (!n) return { found: false, connected: false, canText: false, canCall: false }
  if (n.sms_url !== urls.sms || n.voice_url !== urls.voice) {
    await post(`/IncomingPhoneNumbers/${n.sid}.json`, { SmsUrl: urls.sms, SmsMethod: 'POST', VoiceUrl: urls.voice, VoiceMethod: 'POST' })
  }
  return { found: true, connected: true, canText: n.capabilities?.sms !== false, canCall: n.capabilities?.voice !== false }
}

export interface SentMessage { sid: string; status: string }

/** Sends a text from the business number */
export async function sendSms(p: { from: string; to: string; body: string; statusCallback?: string }): Promise<SentMessage> {
  const out = await post<{ sid: string; status: string }>('/Messages.json', {
    From: p.from, To: p.to, Body: p.body, StatusCallback: p.statusCallback,
  })
  return { sid: out.sid, status: out.status }
}

/** Starts a call to `to`; when it's answered Twilio fetches `url` for what to do */
export async function createCall(p: { from: string; to: string; url: string; statusCallback?: string; timeout?: number; machineDetection?: boolean }): Promise<{ sid: string; status: string }> {
  const out = await post<{ sid: string; status: string }>('/Calls.json', {
    From: p.from, To: p.to, Url: p.url, Method: 'POST',
    StatusCallback: p.statusCallback, StatusCallbackMethod: p.statusCallback ? 'POST' : undefined,
    Timeout: p.timeout ? String(p.timeout) : undefined,
    // Tells a person from a voicemail greeting before the call's url runs (AnsweredBy)
    MachineDetection: p.machineDetection ? 'Enable' : undefined,
  })
  return { sid: out.sid, status: out.status }
}

/** A voicemail recording's audio (mp3), for playing in the app */
export async function fetchRecording(recordingSid: string): Promise<Response> {
  const { sid, token } = credentials()
  if (!/^RE[0-9a-f]{32}$/i.test(recordingSid)) throw new TwilioError('Not a recording', null, 400)
  return fetch(`${API}/Accounts/${sid}/Recordings/${recordingSid}.mp3`, { headers: { Authorization: authHeader(sid, token) } })
}

/**
 * Did Twilio send this webhook? Its signature is an HMAC-SHA1, keyed with the
 * auth token, of the full URL it called followed by each POST field's name
 * and value in name order (twilio.com/docs/usage/security).
 */
export function validTwilioSignature(url: string, params: Record<string, string>, signature: string | null, token = process.env.TWILIO_AUTH_TOKEN): boolean {
  if (!signature || !token) return false
  const data = url + Object.keys(params).sort().map(k => k + params[k]).join('')
  const expected = createHmac('sha1', token).update(Buffer.from(data, 'utf-8')).digest('base64')
  const a = Buffer.from(expected)
  const b = Buffer.from(signature)
  return a.length === b.length && timingSafeEqual(a, b)
}

// ── TwiML ────────────────────────────────────────────────────────────────

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/** Australian voice for anything Twilio says */
export const SAY = 'voice="Polly.Olivia-Neural" language="en-AU"'

export function twiml(inner: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>`
}

export function say(text: string): string {
  return `<Say ${SAY}>${xmlEscape(text)}</Say>`
}
