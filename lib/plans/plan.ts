import type { CardCategory } from '@/lib/actions/cards'
import { moveLine, type ParkedFor, type Turn, type Wait } from './moves'
import { isSituationType, type SituationType } from '@/lib/learning/stages'

// The job plan (tech spec §26): what the planner keeps on a job, and the free
// rules that turn its answer into the job's one card — read, checked and
// bounded here so the planner (planner.ts) and the card it writes (apply.ts)
// share them.

/** How firm a date is, from what was said */
export const FIRMNESS = ['suggested', 'offered', 'agreed', 'booked_with_homeowner', 'done', 'cancelled'] as const
export type Firmness = typeof FIRMNESS[number]

/** Whether the homeowner knows a date: told by us, by the trade ("booked in with the insured"), or confirmed it themselves */
export const HOMEOWNER_KNOWS = ['yes', 'no', 'unsure', 'not_needed'] as const
export type HomeownerKnows = typeof HOMEOWNER_KNOWS[number]

/** How the job is going: smooth, some friction, or under pressure (complaints, chasers, slips) */
export const HEALTH = ['calm', 'friction', 'pressure'] as const
export type Health = typeof HEALTH[number]

/** A date in play on the job, as the emails have it */
export type PlanDate = {
  what: string
  who: string | null
  /** Perth date, "2026-12-07", with a time if one was given: "2026-12-07T07:30" */
  when: string
  firmness: Firmness
  homeowner_knows: HomeownerKnows
  /** Where it came from: "Trufix email, Thu 3 Dec" */
  source: string | null
}

/** What's kept on the job (jobs.plan) */
export type JobPlan = {
  summary: string
  health: Health
  health_why: string | null
  /** Who has the ball: "Trufix — confirming the 7th" */
  ball_with: string | null
  dates: PlanDate[]
  /** What's stopping the job from being finished and paid, and whose move it is (moves.ts). Missing on plans made before 22 Dec 2026 */
  blocker?: string | null
  turn?: Turn
  waiting?: Wait[]
  parked_for?: ParkedFor | null
  /** Null: parked until something happens */
  next_look_at: string | null
  next_look_why: string | null
  made_at: string
  model: string
}

/** The job's one card, as the planner answered: what happened, what it means, what to do */
export type JobCard = {
  /** What the job needs now (lib/learning/stages.ts): what IRC's track record is kept by */
  situation_type: SituationType
  /** What's going on and what's needed, without saying what to do: all a watched card shows */
  situation_line: string | null
  title: string
  /** What happened and what it means for the job, with the reason for accepting or pushing back. Spoken-friendly */
  brief: string
  /** Work only a person can do (attend site, a call that can't be a message): lines on the card, nothing to send */
  desk: string[]
  /** What IRC checked or decided itself before writing the card, and on what evidence */
  checks: PlanCheck[]
  breaks_at: string | null
  why_then: string | null
  who: string | null
}

/** How sure IRC is of something it checked: the evidence shows it, or it made the call without proof */
export const CHECK_RESULTS = ['confirmed', 'assumed'] as const
export type CheckResult = typeof CHECK_RESULTS[number]
/** Something IRC checked or decided for the owner instead of asking them: "Trufix has the lockbox code" — confirmed, "their email of Thu 3 Dec quotes it" */
export type PlanCheck = { what: string; result: CheckResult; why: string }

export function readChecks(v: unknown): PlanCheck[] {
  return (Array.isArray(v) ? v : []).slice(0, 6).flatMap(raw => {
    const x = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    const what = clip(str(x.what), 200)
    if (!what) return []
    return [{ what, result: oneOf(CHECK_RESULTS, x.result, 'assumed'), why: clip(str(x.why), 300) }]
  })
}

/** The job's card's source_ref: one live card per job */
export const JOB_CARD_KEY = 'job'

/** What the planner says about another card that's open on the job: still needed, done, or now on the job's card */
export const VERDICTS = ['keep', 'done', 'covered'] as const
export type Verdict = typeof VERDICTS[number]
export type ExistingVerdict = { card_id: string; verdict: Verdict; reason: string }

const DAY_MS = 86_400_000
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const oneOf = <T extends string>(list: readonly T[], v: unknown, fallback: T): T => (list as readonly string[]).includes(str(v)) ? str(v) as T : fallback
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** A Perth date or date-time ("2026-12-07", "2026-12-07T07:30") as an instant. A bare date means 8am that day. Null if it isn't one */
export function perthTime(v: unknown): Date | null {
  const s = str(v)
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2}))?/)
  if (!m) return null
  const d = new Date(`${m[1]}T${m[2] ?? '08'}:${m[3] ?? '00'}:00+08:00`)
  return Number.isNaN(d.getTime()) ? null : d
}

/** The job's card, or null when there's nothing for the owner to do on the job now */
export function readCard(v: unknown): JobCard | null {
  const x = v && typeof v === 'object' ? v as Record<string, unknown> : null
  const title = x ? clip(str(x.title), 160) : ''
  if (!x || !title) return null
  const breaks = perthTime(x.breaks_at)
  return {
    situation_type: isSituationType(str(x.situation_type)) ? str(x.situation_type) as SituationType : 'other',
    situation_line: clip(str(x.situation_line), 300) || null,
    title,
    brief: clip(str(x.brief), 900),
    desk: (Array.isArray(x.desk) ? x.desk : []).map(d => clip(str(d), 200)).filter(Boolean).slice(0, 5),
    checks: readChecks(x.checks),
    breaks_at: breaks ? breaks.toISOString() : null,
    why_then: clip(str(x.why_then), 300) || null,
    who: clip(str(x.who), 120) || null,
  }
}

/** The ids of the card's steps the planner kept as they are (only ones on the card, not done) */
export function readKept(v: unknown, stepIds: Set<string>): Set<string> {
  return new Set((Array.isArray(v) ? v : []).map(str).filter(id => stepIds.has(id)))
}

export function readDates(v: unknown): PlanDate[] {
  return (Array.isArray(v) ? v : []).slice(0, 20).flatMap(raw => {
    const x = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    const what = clip(str(x.what), 160)
    const when = str(x.when).match(/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?/)?.[0]
    if (!what || !when) return []
    return [{
      what,
      who: clip(str(x.who), 120) || null,
      when,
      firmness: oneOf(FIRMNESS, x.firmness, 'suggested'),
      homeowner_knows: oneOf(HOMEOWNER_KNOWS, x.homeowner_knows, 'unsure'),
      source: clip(str(x.source), 160) || null,
    }]
  })
}

export function readVerdicts(v: unknown, openIds: Set<string>): ExistingVerdict[] {
  const seen = new Set<string>()
  return (Array.isArray(v) ? v : []).flatMap(raw => {
    const x = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
    const id = str(x.card_id)
    if (!openIds.has(id) || seen.has(id)) return []
    seen.add(id)
    return [{ card_id: id, verdict: oneOf(VERDICTS, x.verdict, 'keep'), reason: clip(str(x.reason), 400) }]
  })
}

/** When to look at the job again even if nothing happens: between half an hour and two weeks; a week if not said */
export function nextLook(v: unknown, at: Date): Date {
  const t = perthTime(v)
  const min = at.getTime() + 30 * 60_000
  const max = at.getTime() + 14 * DAY_MS
  if (!t) return new Date(at.getTime() + 7 * DAY_MS)
  return new Date(Math.min(max, Math.max(min, t.getTime())))
}

/** A card's priority from when it breaks: within a day urgent, within four normal, later low */
export function priorityFor(breaksAt: string | null, at: Date): number {
  if (!breaksAt) return 50
  const left = Date.parse(breaksAt) - at.getTime()
  return left <= DAY_MS ? 90 : left <= 4 * DAY_MS ? 50 : 20
}

/** The star the job's card wears: Attend and Submit when it's only the owner's own work, otherwise Everything else */
export function categoryFor(hasSteps: boolean, hasDesk: boolean): CardCategory {
  return !hasSteps && hasDesk ? 'attend_submit' : 'other'
}

/** The plan as kept on the job */
export function readPlan(out: Record<string, unknown>, at: Date, model: string): JobPlan {
  return {
    summary: clip(str(out.summary), 600),
    health: oneOf(HEALTH, out.health, 'calm'),
    health_why: clip(str(out.health_why), 300) || null,
    ball_with: clip(str(out.ball_with), 200) || null,
    dates: readDates(out.dates),
    next_look_at: nextLook(out.next_look_at, at).toISOString(),
    next_look_why: clip(str(out.next_look_why), 300) || null,
    made_at: at.toISOString(),
    model,
  }
}

const KNOWS: Record<HomeownerKnows, string> = { yes: 'homeowner knows', no: 'homeowner NOT told', unsure: 'homeowner may not know', not_needed: 'homeowner not involved' }

/** The plan in a few lines, for the next plan and the briefing */
export function planText(plan: JobPlan | null): string {
  if (!plan) return '(no plan yet)'
  const dates = plan.dates.map(d => `- ${d.when.replace('T', ' ')}: ${d.what}${d.who ? ` (${d.who})` : ''} — ${d.firmness.replace(/_/g, ' ')}, ${KNOWS[d.homeowner_knows]}${d.source ? ` [${d.source}]` : ''}`)
  return [
    `Summary: ${plan.summary}`,
    `How it's going: ${plan.health}${plan.health_why ? ` — ${plan.health_why}` : ''}`,
    plan.blocker ? `Stopping it: ${plan.blocker}` : '',
    plan.turn ? `Whose move: ${moveLine(plan)}` : plan.ball_with ? `Ball with: ${plan.ball_with}` : '',
    dates.length ? `Dates:\n${dates.join('\n')}` : 'Dates: none known',
  ].filter(Boolean).join('\n')
}
