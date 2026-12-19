import type { BillKind } from './types'

// When a bill is paid by. The owner's rule: within 14 days of receiving it at
// most, whatever the invoice's terms or due date say (30-day terms, "due in
// 3 days" — still received + 14). Deposits are the exception: straight away.
// Dates are Perth days.

export const PAY_WITHIN_DAYS = 14

const TZ = 'Australia/Perth'

/** The Perth calendar day of an instant, as YYYY-MM-DD */
export function perthDay(at: Date | string): string {
  const d = typeof at === 'string' ? new Date(at) : at
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

export function addDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Whole days from one YYYY-MM-DD to another (negative when `to` is earlier) */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000)
}

/** The pay-by day: received + 14 days; a deposit, the day it arrived */
export function payBy(receivedAt: Date | string, kind: BillKind): string {
  const day = perthDay(receivedAt)
  return kind === 'deposit' ? day : addDays(day, PAY_WITHIN_DAYS)
}
