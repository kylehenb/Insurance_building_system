import { isoToPerthLocal, parseSendAt, perthLocalToIso, spokenSendAt } from '@/lib/mail/schedule-rules'

// When follow-ups fall due (tech spec §23.11). Pure, so the browser's Remind
// me, + To-do and card views can use them; followups.ts (which reaches the
// database and server-only code) re-exports them.

/** A follow-up set for a day comes onto the list at the start of that day */
const START_OF_DAY = '08:00'
const DAY_MS = 86_400_000

const perthToday = (now: Date) => isoToPerthLocal(now.toISOString()).slice(0, 10)

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

function addMonths(date: string, months: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + months)
  return d.toISOString().slice(0, 10)
}

/** That Perth day at the start of the office day */
export const followUpDay = (date: string) => perthLocalToIso(`${date}T${START_OF_DAY}`)

/**
 * When a follow-up is due, from what the person said: a number of days
 * ("7", "7 days"), weeks or months ("2 weeks", "1 month"), a Perth date
 * ("2026-11-02", 8am that day) or a Perth date and time. Null if unreadable.
 */
export function parseFollowUpWhen(value: unknown, now = new Date()): string | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? followUpDay(addDays(perthToday(now), Math.round(value))) : null
  if (typeof value !== 'string') return null
  const v = value.trim().toLowerCase()
  const n = v.match(/^(?:in\s+)?(\d{1,3})\s*(d|days?|w|weeks?|m|months?)?$/)
  if (n) {
    const count = Number(n[1])
    if (!count) return null
    const unit = n[2]?.[0] ?? 'd'
    const day = unit === 'm' ? addMonths(perthToday(now), count) : addDays(perthToday(now), unit === 'w' ? count * 7 : count)
    return followUpDay(day)
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return followUpDay(v)
  return parseSendAt(value)
}

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay()
const isWeekend = (date: string) => weekday(date) === 0 || weekday(date) === 6

/** The next Monday to Friday on or after this Perth day */
export function nextWorkingDay(date: string): string {
  let d = date
  while (isWeekend(d)) d = addDays(d, 1)
  return d
}

/**
 * When to chase something asked for now: that many working days on, at the
 * start of the office day (0: in a few hours, or first thing the next working
 * day if that's after hours or the weekend).
 */
export function chaseDue(workingDays: number, now = new Date()): string {
  const today = perthToday(now)
  if (workingDays <= 0) {
    const soon = new Date(now.getTime() + 3 * 3_600_000)
    const local = isoToPerthLocal(soon.toISOString())
    const hour = Number(local.slice(11, 13))
    if (local.slice(0, 10) === today && !isWeekend(today) && hour >= 8 && hour < 17) return soon.toISOString()
    return followUpDay(nextWorkingDay(addDays(today, 1)))!
  }
  let d = today
  for (let left = Math.round(workingDays); left > 0;) {
    d = addDays(d, 1)
    if (!isWeekend(d)) left--
  }
  return followUpDay(d)!
}

/** Working days from one time to another (Perth days, Monday to Friday), for saying how long a wait was */
export function workingDaysBetween(fromIso: string, toIso: string): number {
  let d = isoToPerthLocal(fromIso).slice(0, 10)
  const end = isoToPerthLocal(toIso).slice(0, 10)
  let n = 0
  while (d < end) {
    d = addDays(d, 1)
    if (!isWeekend(d)) n++
  }
  return n
}

/** The quick choices in Remind me */
export function followUpPresets(now = new Date()): { label: string; at: string }[] {
  const today = perthToday(now)
  return [
    { label: 'In 3 days', at: followUpDay(addDays(today, 3))! },
    { label: 'In a week', at: followUpDay(addDays(today, 7))! },
    { label: 'In 2 weeks', at: followUpDay(addDays(today, 14))! },
    { label: 'In a month', at: followUpDay(addMonths(today, 1))! },
  ]
}

/** "Mon 2 Nov", with the time only when it isn't the start of the day */
export function spokenDue(iso: string): string {
  const spoken = spokenSendAt(iso)
  return isoToPerthLocal(iso).endsWith(`T${START_OF_DAY}`) ? spoken.replace(/, [^,]*$/, '') : spoken
}
