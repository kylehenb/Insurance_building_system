import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import type { TccCallDetails } from '@/lib/documents/print-data'

// The clearance certificate (Telephone Clearance Certificate, "TCC"): the
// insured confirmed the repairs are complete and they're satisfied. Filled
// in from the clearance call — when, how, and who made it. Shared by the
// quote's TCC dialog, the voice connector's clearance certificate tools and
// action card steps, so the certificate reads the same however it's made.

export const CLEARANCE_CONTACT_METHODS = ['Phone call', 'Text message', 'Email', 'In person', 'Other'] as const

const PERTH = 'Australia/Perth'
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/** "2026-12-20" → "20 December 2026"; any other text is kept as written (trimmed). */
export function formatClearanceDate(input: string): string {
  const s = input.trim()
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
  if (!iso) return s
  const [, y, m, d] = iso.map(Number)
  if (m < 1 || m > 12 || d < 1 || d > 31) return s
  const month = MONTHS[m - 1]
  return `${d} ${month[0].toUpperCase()}${month.slice(1)} ${y}`
}

/** "15:05" / "3:05pm" / "3pm" → "3:05 PM" / "3:00 PM"; any other text is kept as written. */
export function formatClearanceTime(input: string): string {
  const s = input.trim()
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?$/i.exec(s)
  if (!m) return s
  let hour = Number(m[1])
  const minute = m[2] ?? '00'
  const suffix = m[3]?.replace(/\./g, '').toLowerCase()
  if (!suffix && !m[2]) return s // a bare number isn't a time
  if (hour > 23 || Number(minute) > 59) return s
  if (suffix === 'pm' && hour < 12) hour += 12
  if (suffix === 'am' && hour === 12) hour = 0
  return `${hour % 12 || 12}:${minute} ${hour >= 12 ? 'PM' : 'AM'}`
}

/** The method as the certificate's dropdown words it ("phone" → "Phone call"); other text kept. */
export function clearanceContactMethod(input: string): string {
  const s = input.trim()
  const lower = s.toLowerCase()
  const exact = CLEARANCE_CONTACT_METHODS.find(m => m.toLowerCase() === lower)
  if (exact) return exact
  if (/^(phone|call|telephone|rang)/.test(lower)) return 'Phone call'
  if (/^(text|sms)/.test(lower)) return 'Text message'
  if (/^e-?mail/.test(lower)) return 'Email'
  if (/^(in person|on site|onsite|face)/.test(lower)) return 'In person'
  return s
}

/** Today's date and the time now in Perth, as the certificate prints them. */
export function perthNowForClearance(now: Date = new Date()): { date: string; time: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-AU', {
    timeZone: PERTH, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(now).map(p => [p.type, p.value]))
  return {
    date: formatClearanceDate(`${parts.year}-${parts.month}-${parts.day}`),
    time: formatClearanceTime(`${parts.hour}:${parts.minute}`),
  }
}

export interface ClearanceCallInput {
  date?: string | null
  time?: string | null
  method?: string | null
  completedBy?: string | null
}

/**
 * The call details for the certificate: what was given, tidied into the
 * certificate's wording, and for anything left out — today, now (Perth),
 * a phone call, made by the person sending it. `defaulted` names what was
 * filled in that way, so it can be read back.
 */
export function clearanceCall(
  input: ClearanceCallInput,
  { now = new Date(), completedBy = '' }: { now?: Date; completedBy?: string } = {},
): { call: TccCallDetails; defaulted: (keyof TccCallDetails)[] } {
  const given = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v : null)
  const perth = perthNowForClearance(now)
  const defaulted: (keyof TccCallDetails)[] = []
  const pick = (key: keyof TccCallDetails, value: string | null, fallback: string, tidy: (s: string) => string) => {
    if (value !== null) return tidy(value)
    defaulted.push(key)
    return fallback
  }
  const call: TccCallDetails = {
    date: pick('date', given(input.date), perth.date, formatClearanceDate),
    time: pick('time', given(input.time), perth.time, formatClearanceTime),
    method: pick('method', given(input.method), 'Phone call', clearanceContactMethod),
    completedBy: pick('completedBy', given(input.completedBy), completedBy.trim(), s => s.trim()),
  }
  return { call, defaulted }
}

type Ctx = { supabase: SupabaseClient<Database>; tenantId: string }

/**
 * The quote a job's certificate is made from (the certificate shows only the
 * job's details; the quote is how the send and print pages find the job): the
 * current approved quote, else the newest current quote that wasn't rejected,
 * else the newest current one. Null when the job has no quote.
 */
export async function clearanceQuoteId(ctx: Ctx, jobId: string): Promise<string | null> {
  const { data, error } = await ctx.supabase
    .from('quotes').select('id, status, is_active_version, created_at')
    .eq('tenant_id', ctx.tenantId).eq('job_id', jobId)
    .order('created_at', { ascending: false })
  if (error) throw error
  const current = (data ?? []).filter(q => q.is_active_version !== false)
  const approved = current.find(q => q.status === 'approved' || q.status === 'partially_approved')
  const live = current.find(q => q.status !== 'rejected')
  return (approved ?? live ?? current[0])?.id ?? null
}

/** The user's name as the certificate's "Completed by" ('' when unknown). */
export async function clearanceUserName(ctx: Ctx, userId: string | null | undefined): Promise<string> {
  if (!userId) return ''
  const { data } = await ctx.supabase.from('users').select('name').eq('id', userId).eq('tenant_id', ctx.tenantId).maybeSingle()
  return data?.name?.trim() ?? ''
}
