import type { SupabaseClient } from '@supabase/supabase-js'

// Perth send hours (tech spec §23): emails IRC sends for the office — voice,
// chat and action card steps (send_email) — go out only when it's reasonable
// to land in someone's inbox. Outside them they're scheduled for the next
// opening instead (the owner often works from overseas at odd hours). "Send it
// now" (send_now) sends straight away. Public holidays keep weekend hours.

/** Perth wall-clock opening and closing, "HH:MM" */
export type Window = { start: string; end: string }
export type SendHours = { on: boolean; weekday: Window; weekend: Window; holidays: Set<string> }

export const SEND_HOURS_KEY = 'send_hours_hold'
export const WEEKDAY_KEY = 'send_hours_weekday'
export const WEEKEND_KEY = 'send_hours_weekend'
export const DEFAULT_WEEKDAY: Window = { start: '06:30', end: '19:00' }
export const DEFAULT_WEEKEND: Window = { start: '08:00', end: '16:00' }

const PERTH_MS = 8 * 3_600_000
const DAY_MS = 86_400_000
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/

/** "06:30-19:00" → a window; anything else → the fallback */
export function readWindow(v: string | null | undefined, fallback: Window): Window {
  const [start, end] = (v ?? '').split('-').map(s => s.trim())
  return start && end && TIME.test(start) && TIME.test(end) && start < end ? { start, end } : fallback
}

const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))

/** When an email sent at `at` should go instead: null when it's within hours (or the hold is off) */
export function nextSendTime(at: Date, hours: SendHours): Date | null {
  if (!hours.on) return null
  const perth = new Date(at.getTime() + PERTH_MS)
  const midnight = Date.UTC(perth.getUTCFullYear(), perth.getUTCMonth(), perth.getUTCDate()) - PERTH_MS
  for (let d = 0; d <= 7; d++) {
    const dayStart = midnight + d * DAY_MS
    const local = new Date(dayStart + PERTH_MS)
    const date = local.toISOString().slice(0, 10)
    const weekend = local.getUTCDay() === 0 || local.getUTCDay() === 6 || hours.holidays.has(date)
    const w = weekend ? hours.weekend : hours.weekday
    const open = dayStart + minutes(w.start) * 60_000
    const close = dayStart + minutes(w.end) * 60_000
    if (at.getTime() < open) return new Date(open)
    if (at.getTime() < close) return d === 0 ? null : new Date(open)
  }
  return null
}

/** The company's send hours (on unless turned off) */
export async function sendHours(db: SupabaseClient, tenantId: string): Promise<SendHours> {
  const { data } = await db.from('automation_config').select('key, value').eq('tenant_id', tenantId)
    .in('key', [SEND_HOURS_KEY, WEEKDAY_KEY, WEEKEND_KEY, 'public_holidays'])
  const v = new Map(((data as { key: string; value: string | null }[] | null) ?? []).map(r => [r.key, r.value]))
  let holidays: string[] = []
  try {
    const parsed = JSON.parse(v.get('public_holidays') ?? '[]')
    holidays = Array.isArray(parsed) ? parsed.map((h: { date?: unknown }) => String(h?.date ?? '')).filter(Boolean) : []
  } catch { /* none */ }
  return {
    on: (v.get(SEND_HOURS_KEY) ?? 'on').trim().toLowerCase() !== 'off',
    weekday: readWindow(v.get(WEEKDAY_KEY), DEFAULT_WEEKDAY),
    weekend: readWindow(v.get(WEEKEND_KEY), DEFAULT_WEEKEND),
    holidays: new Set(holidays),
  }
}
