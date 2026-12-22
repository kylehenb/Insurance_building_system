import { isDonePhase } from '@/lib/jobs/phase-labels'

// What's stopping the job, and whose move is it (tech spec §26.3a). Every open
// job always has one answer:
//   ours    there's something for the office to do: it has a card
//   theirs  waiting on someone, each with the day it's due by. That day passing
//           with nothing heard makes it ours: the job gets the full look and a
//           card with the chase drafted
//   parked  nothing to do and nobody to chase: a quote decision, payment or a
//           signature (never chased, lib/actions/set-aside.ts), or the owner
//           said to leave it
// The planner says what it's waiting on; whose move it is follows from that and
// from whether there's a card, worked out here so it can't be left open.
// Safe to import in the browser.

export type Turn = 'ours' | 'theirs' | 'parked'
export const PARKED_FOR = ['quote_decision', 'payment', 'signature', 'owner_said'] as const
export type ParkedFor = typeof PARKED_FOR[number]
export const PARKED_LABELS: Record<ParkedFor, string> = {
  quote_decision: 'waiting on a decision on the quote', payment: 'waiting on payment', signature: 'waiting on a signature', owner_said: 'left for now, as you said',
}

/** Someone the job is waiting on, for what, and when it's our move if nothing comes */
export type Wait = { who: string; what: string; by: string }
export type Move = { blocker: string | null; turn: Turn; waiting: Wait[]; parked_for: ParkedFor | null }

const DAY_MS = 86_400_000
/** A wait with no day given */
const DEFAULT_WAIT_MS = 3 * DAY_MS
/** Parked, but not somewhere the job's records say it can sit: raised again after this */
export const PARKED_LOOK_MS = 14 * DAY_MS
const MAX_LOOK_MS = 14 * DAY_MS

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Why a job can sit where it is with nothing for anyone to chase, from its phase; null when it can't */
export function parkedPhase(phase: string | null | undefined, step: string | null | undefined): ParkedFor | null {
  if (isDonePhase(phase)) return 'payment'
  if (phase === 'awaiting_decision') return 'quote_decision'
  if (phase === 'awaiting_signature' && (step === 'awaiting_signature' || step === 'awaiting_signature_excess')) return 'signature'
  return null
}

/** A Perth date ("2026-12-07" is 8am that day) or date-time */
function perth(v: unknown): number {
  const m = str(v).match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2}))?/)
  return m ? Date.parse(`${m[1]}T${m[2] ?? '08'}:${m[3] ?? '00'}:00+08:00`) : NaN
}

/**
 * The job's move from the planner's answer. Null when it hasn't said: no card,
 * nobody it's waiting on, and nowhere the job can be parked.
 */
export function readMove(out: Record<string, unknown>, p: { hasCard: boolean; phase: string | null; step: string | null; at: Date }): Move | null {
  const at = p.at.getTime()
  let setAside: ParkedFor | null = null
  const waiting = (Array.isArray(out.waiting) ? out.waiting : []).slice(0, 10).flatMap((raw): Wait[] => {
    const x = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    const who = clip(str(x.who), 120)
    const what = clip(str(x.what), 200)
    if (!who || !what) return []
    // Decisions, payments and signatures are never chased, whatever day it gave
    const about = str(x.about)
    if (about === 'quote_decision' || about === 'payment' || about === 'signature') { setAside ??= about; return [] }
    const by = perth(x.by)
    return [{ who, what, by: new Date(Number.isNaN(by) ? at + DEFAULT_WAIT_MS : Math.max(by, at + DAY_MS / 2)).toISOString() }]
  }).sort((a, b) => a.by.localeCompare(b.by))
  const blocker = clip(str(out.blocker), 300) || null
  if (p.hasCard) return { blocker, turn: 'ours', waiting, parked_for: null }
  if (waiting.length) return { blocker, turn: 'theirs', waiting, parked_for: null }
  const said = (PARKED_FOR as readonly string[]).includes(str(out.parked_for)) ? str(out.parked_for) as ParkedFor : null
  const parked = said ?? setAside ?? parkedPhase(p.phase, p.step)
  return parked ? { blocker, turn: 'parked', waiting: [], parked_for: parked } : null
}

/** When the job is next looked at if nothing happens; null for a job that can stay parked until something does */
export function lookAfter(move: Move, planned: string, p: { phase: string | null; step: string | null; at: Date }): string | null {
  const at = p.at.getTime()
  if (move.turn === 'parked') {
    if (move.parked_for !== 'owner_said' && parkedPhase(p.phase, p.step)) return null
    return new Date(at + PARKED_LOOK_MS).toISOString()
  }
  const due = Math.min(Date.parse(planned) || at + MAX_LOOK_MS, ...move.waiting.map(w => Date.parse(w.by)), at + MAX_LOOK_MS)
  return new Date(due).toISOString()
}

type Kept = { turn?: Turn | null; waiting?: Wait[] | null } | null | undefined

/** What was due from someone and hasn't come: our move now */
export const overdue = (plan: Kept, at: Date): Wait[] => (plan?.waiting ?? []).filter(w => Date.parse(w.by) <= at.getTime())

/** After a look that changed nothing: a week on, or sooner when something is due */
export function nextQuietLook(plan: Kept, at: Date, weekMs: number): string {
  const ahead = (plan?.waiting ?? []).map(w => Date.parse(w.by)).filter(t => t > at.getTime())
  return new Date(Math.min(at.getTime() + weekMs, ...ahead)).toISOString()
}

const day = (iso: string) => new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Perth', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(iso))
const waitLine = (w: Wait) => `${w.who}: ${w.what}, by ${day(w.by)}`

/** Whose move it is, in a line: "Waiting on Pearl Painting: a start date, by Tue 5 Jan" */
export function moveLine(m: { turn?: Turn | null; blocker?: string | null; waiting?: Wait[] | null; parked_for?: ParkedFor | null } | null | undefined): string | null {
  if (!m?.turn) return null
  const waits = (m.waiting ?? []).map(waitLine).join('; ')
  if (m.turn === 'ours') return `Our move${m.blocker ? `: ${m.blocker}` : ''}${waits ? ` (also waiting on ${waits})` : ''}`
  if (m.turn === 'theirs') return `Waiting on ${waits}`
  return `Parked: ${PARKED_LABELS[m.parked_for ?? 'owner_said']}`
}
