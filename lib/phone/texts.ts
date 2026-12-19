import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { canText, displayPhone, toE164 } from '@/lib/phone/numbers'
import { getLine, webhookUrl, type PhoneLine } from '@/lib/phone/lines'
import { matchPhone, type PhoneMatch } from '@/lib/phone/match'
import { sendSms } from '@/lib/phone/twilio'
import { notifyPhoneUsers } from '@/lib/phone/push'

// Texts on the business number. Every text, in or out, is a communications
// row (type 'sms', source 'phone') on the person's job when there is one —
// so it's on the job's Comms feed — and the phone app groups them by number.
// The app's Send button, the approval queue and the voice tool all send
// through sendText.

type Db = SupabaseClient<Database>

/** Something the person sending should be told (no number, can't text a landline…) */
export class PhoneError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PhoneError'
  }
}

export const MAX_TEXT = 1200

export interface SentText {
  id: string
  to: string
  name: string | null
  jobId: string | null
  jobNumber: string | null
  status: string
}

async function requireLine(db: Db, tenantId: string): Promise<PhoneLine> {
  const line = await getLine(db, tenantId)
  if (!line) throw new PhoneError('There’s no business number set up yet (Phone app → Settings).')
  return line
}

async function jobNumberOf(db: Db, tenantId: string, jobId: string): Promise<string> {
  const { data } = await db.from('jobs').select('job_number').eq('tenant_id', tenantId).eq('id', jobId).maybeSingle()
  if (!data) throw new PhoneError('That job wasn’t found.')
  return data.job_number
}

export async function sendText(db: Db, p: { tenantId: string; userId: string | null; to: string; body: string; jobId?: string | null; name?: string | null }): Promise<SentText> {
  const to = toE164(p.to)
  if (!to) throw new PhoneError(`"${p.to}" isn’t a phone number.`)
  if (!canText(to)) throw new PhoneError(`${displayPhone(to)} is a landline or 13/1300/1800 number, which can’t get texts.`)
  const body = p.body.trim()
  if (!body) throw new PhoneError('The text is empty.')
  if (body.length > MAX_TEXT) throw new PhoneError(`That text is too long (${body.length} characters; up to ${MAX_TEXT}).`)
  const line = await requireLine(db, p.tenantId)

  const match = await matchPhone(db, p.tenantId, to)
  const jobId = p.jobId ?? match.jobId
  const jobNumber = p.jobId ? await jobNumberOf(db, p.tenantId, p.jobId) : match.jobNumber
  const name = p.name?.trim() || match.name

  const sent = await sendSms({ from: line.number, to, body, statusCallback: webhookUrl('sms/status') })
  const { data, error } = await db.from('communications').insert({
    tenant_id: p.tenantId, job_id: jobId, type: 'sms', direction: 'outbound', source: 'phone', persona: 'human',
    contact_type: match.contactType, contact_name: name, contact_detail: to, content: body,
    created_by: p.userId, provider_sid: sent.sid, delivery_status: sent.status, read_at: new Date().toISOString(),
  }).select('id').single()
  // The text has gone: a failure to save it mustn't send it twice, so say what happened
  if (error) throw new PhoneError(`The text was sent, but saving it failed: ${error.message}`)
  return { id: data.id, to, name, jobId, jobNumber, status: sent.status }
}

/** An incoming text (Twilio webhook). Saved once per message, then everyone's phones are told. */
export async function receiveText(db: Db, line: PhoneLine, p: { from: string; body: string; sid: string; media: number }): Promise<{ id: string; match: PhoneMatch } | null> {
  const from = toE164(p.from) ?? p.from
  const { data: dup } = await db.from('communications').select('id').eq('tenant_id', line.tenant_id).eq('provider_sid', p.sid).maybeSingle()
  if (dup) return null
  const match = await matchPhone(db, line.tenant_id, from)
  const body = p.body.trim() || (p.media ? `[${p.media === 1 ? 'A picture' : `${p.media} pictures`} — open the text on Twilio to see ${p.media === 1 ? 'it' : 'them'}]` : '')
  const { data, error } = await db.from('communications').insert({
    tenant_id: line.tenant_id, job_id: match.jobId, type: 'sms', direction: 'inbound', source: 'phone',
    contact_type: match.contactType, contact_name: match.name, contact_detail: from, content: body,
    provider_sid: p.sid, delivery_status: 'received',
  }).select('id').single()
  if (error) {
    if (error.code === '23505') return null // the same message, saved by a retry a moment ago
    throw error
  }
  const who = match.name || displayPhone(from)
  await notifyPhoneUsers(db, line.tenant_id, 'send.texts', {
    title: match.jobNumber ? `${who} · ${match.jobNumber}` : who,
    body: body.slice(0, 180),
    url: `/m/phone?c=${encodeURIComponent(from)}`,
    tag: `t${from}`,
  })
  return { id: data.id, match }
}

/** Twilio's delivery updates for a text sent */
export async function updateTextStatus(db: Db, sid: string, status: string, errorCode?: string | null): Promise<void> {
  const value = errorCode && (status === 'failed' || status === 'undelivered') ? `${status} (${errorCode})` : status
  await db.from('communications').update({ delivery_status: value }).eq('provider_sid', sid).eq('type', 'sms')
}

// ── Reading ──────────────────────────────────────────────────────────────

export interface PhoneItem {
  id: string
  type: 'sms' | 'phone'
  direction: 'inbound' | 'outbound'
  content: string | null
  status: string | null
  callSeconds: number | null
  hasRecording: boolean
  at: string
  read: boolean
  jobId: string | null
}

export interface Conversation {
  number: string
  display: string
  name: string | null
  jobId: string | null
  jobNumber: string | null
  last: PhoneItem
  /** The latest call with them, for the Calls list */
  lastCall: PhoneItem | null
  unread: number
}

type Row = {
  id: string; type: string; direction: string | null; content: string | null; delivery_status: string | null
  call_seconds: number | null; recording_sid: string | null; created_at: string | null; read_at: string | null
  job_id: string | null; contact_detail: string | null; contact_name: string | null
}

const COLS = 'id, type, direction, content, delivery_status, call_seconds, recording_sid, created_at, read_at, job_id, contact_detail, contact_name'

function item(r: Row): PhoneItem {
  return {
    id: r.id, type: r.type === 'phone' ? 'phone' : 'sms', direction: r.direction === 'outbound' ? 'outbound' : 'inbound',
    content: r.content, status: r.delivery_status, callSeconds: r.call_seconds, hasRecording: !!r.recording_sid,
    at: r.created_at ?? new Date(0).toISOString(), read: r.direction === 'outbound' || !!r.read_at, jobId: r.job_id,
  }
}

/** Something waiting: an unread text, a missed call, a voicemail */
const unread = (r: Row) => r.direction === 'inbound' && !r.read_at && (r.type === 'sms' || r.delivery_status === 'missed' || r.delivery_status === 'voicemail')

/** Everyone texted or called, latest first */
export async function listConversations(db: Db, tenantId: string, limit = 60): Promise<Conversation[]> {
  const { data, error } = await db.from('communications').select(COLS)
    .eq('tenant_id', tenantId).in('type', ['sms', 'phone']).eq('source', 'phone')
    .order('created_at', { ascending: false }).limit(1500)
  // Before the phone migration is applied its columns aren't there: nothing yet
  if (error && (error.code === '42703' || error.code === '42P01')) return []
  if (error) throw error
  const byNumber = new Map<string, Row[]>()
  for (const r of (data ?? []) as Row[]) {
    if (!r.contact_detail) continue
    const list = byNumber.get(r.contact_detail) ?? []
    list.push(r)
    byNumber.set(r.contact_detail, list)
  }
  const jobIds = new Set<string>()
  const convs = [...byNumber.entries()].slice(0, limit).map(([number, rows]) => {
    const jobId = rows.find(r => r.job_id)?.job_id ?? null
    if (jobId) jobIds.add(jobId)
    return { number, display: displayPhone(number), name: rows.find(r => r.contact_name)?.contact_name ?? null, jobId, jobNumber: null as string | null, last: item(rows[0]), lastCall: (() => { const c = rows.find(r => r.type === 'phone'); return c ? item(c) : null })(), unread: rows.filter(unread).length }
  })
  if (jobIds.size) {
    const { data: jobs } = await db.from('jobs').select('id, job_number').eq('tenant_id', tenantId).in('id', [...jobIds])
    const nums = new Map((jobs ?? []).map(j => [j.id, j.job_number]))
    for (const c of convs) c.jobNumber = c.jobId ? nums.get(c.jobId) ?? null : null
  }
  return convs
}

/** One person's texts and calls, oldest first, with who they are */
export async function getConversation(db: Db, tenantId: string, raw: string): Promise<{ number: string; display: string; match: PhoneMatch; items: PhoneItem[]; canText: boolean }> {
  const number = toE164(raw)
  if (!number) throw new PhoneError(`"${raw}" isn’t a phone number.`)
  const [{ data, error }, match] = await Promise.all([
    db.from('communications').select(COLS).eq('tenant_id', tenantId).eq('contact_detail', number).in('type', ['sms', 'phone']).eq('source', 'phone')
      .order('created_at', { ascending: false }).limit(300),
    matchPhone(db, tenantId, number),
  ])
  if (error) throw error
  return { number, display: displayPhone(number), match, items: ((data ?? []) as Row[]).reverse().map(item), canText: canText(number) }
}

/** Opening a conversation reads its texts, missed calls and voicemails */
export async function markConversationRead(db: Db, tenantId: string, number: string): Promise<void> {
  await db.from('communications').update({ read_at: new Date().toISOString() })
    .eq('tenant_id', tenantId).eq('contact_detail', number).in('type', ['sms', 'phone']).eq('source', 'phone')
    .eq('direction', 'inbound').is('read_at', null)
}

/** How many conversations have something waiting (the app's badge) */
export async function unreadCount(db: Db, tenantId: string): Promise<number> {
  const { data } = await db.from('communications').select('contact_detail, type, delivery_status, direction, read_at')
    .eq('tenant_id', tenantId).in('type', ['sms', 'phone']).eq('source', 'phone').eq('direction', 'inbound').is('read_at', null).limit(500)
  return new Set(((data ?? []) as Row[]).filter(unread).map(r => r.contact_detail)).size
}
