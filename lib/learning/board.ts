import type { SupabaseClient } from '@supabase/supabase-js'
import { BAR, clearsBar, riskOf, type Risk } from './autonomy'
import { DECISION_OUTCOMES } from './events'
import { SWITCH_FEATURES } from './auto-confirm'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { logError } from '@/lib/health/errors'
import { settledLessons, type SettledLesson } from './settled'

// The automation board (tech spec §24.12): how much of the work IRC now does
// by itself, week by week, and where each kind of decision stands on its way
// there — running by itself, ready to turn on, or how many more untouched
// decisions it needs. Plus what already acts by itself (to-dos from
// promises, bookings, chases), and what went wrong: undos, switches that
// turned themselves off, lessons the replay check held back. No AI.

/** Features that act by themselves already (to-dos from promises, trades' days, chase dates): accepted is right, anything else is a correction */
export const SELF_ACTING: Record<string, string> = { promise: 'To-dos from what the office promised', auto_booking: 'Trades\u2019 days put on the schedule', waiting_on: 'When to chase' }

export const BOARD_WEEKS = 8
const KIND_LOOK_BACK_DAYS = 90

export type KindStatus = 'running' | 'ready' | 'earning' | 'turned_off'

export type BoardKind = {
  feature: string
  kind: string
  risk: Risk
  /** How many recent decisions the bar looks at, and how many of them it has */
  needed: number
  decided: number
  accepted: number
  /** More untouched decisions in a row it needs to clear its bar (0: clears it now; null: running) */
  to_go: number | null
  status: KindStatus
  off_reason: string | null
}

export type BoardWeek = { week: string; by_itself: number; by_person: number; wrong: number; share: number | null }

export type AutomationBoard = {
  weeks: BoardWeek[]
  kinds: BoardKind[]
  self_acting: { feature: string; label: string; done: number; right: number; corrected: number }[]
  undos: { card_id: string | null; title: string; at: string; why: string | null }[]
  held_back: { feature: string; applies_when: string; lesson: string; why: string | null }[]
  open_questions: number
  /** Lessons followed again and again and never contradicted: ready to become plain code (settled.ts) */
  settled: SettledLesson[]
}

/**
 * How many more untouched decisions in a row a kind needs to clear its bar.
 * outcomes: its recent decisions, newest first, true when untouched.
 */
export function toGo(risk: Risk, outcomes: boolean[]): number {
  const needed = BAR[risk].last
  for (let k = 0; k <= needed; k++) {
    const window = [...Array(k).fill(true), ...outcomes].slice(0, needed)
    if (clearsBar(risk, window.filter(Boolean).length, window.length)) return k
  }
  return needed
}

/** Monday 00:00 Perth (UTC+8) of the week an instant falls in, as YYYY-MM-DD */
export function weekOf(iso: string): string {
  const perth = new Date(new Date(iso).getTime() + 8 * 3_600_000)
  const day = (perth.getUTCDay() + 6) % 7
  perth.setUTCDate(perth.getUTCDate() - day)
  return perth.toISOString().slice(0, 10)
}

type Ev = { feature: string; kind: string | null; outcome: string; instruction: string | null; source_id: string | null; created_at: string; situation: Record<string, unknown> | null }

const isUndo = (e: Ev) => e.feature === 'action_card' && e.outcome === 'skipped' && !!e.instruction?.startsWith('Undone')

/** The board's figures for a company. Never throws: an empty board if it can't be read */
export async function automationBoard(db: SupabaseClient, tenantId: string, now = new Date()): Promise<AutomationBoard> {
  const empty: AutomationBoard = { weeks: [], kinds: [], self_acting: [], undos: [], held_back: [], open_questions: 0, settled: [] }
  try {
    const since = new Date(now.getTime() - Math.max(BOARD_WEEKS * 7, KIND_LOOK_BACK_DAYS) * 86_400_000).toISOString()
    const { data, error } = await db.from('learning_events').select('feature, kind, outcome, instruction, source_id, created_at, situation')
      .eq('tenant_id', tenantId).gte('created_at', since).order('created_at', { ascending: false }).limit(20_000)
    if (error) throw new Error(error.message)
    // Midcity's work is another business's: left out
    const events = ((data ?? []) as Ev[]).filter(e => e.situation?.insurer !== FIELD_APP_INSURER)

    // ── Week by week: cards IRC ran by itself and things that act by themselves, against cards a person decided ──
    const firstWeek = weekOf(new Date(now.getTime() - (BOARD_WEEKS - 1) * 7 * 86_400_000).toISOString())
    const weeks = new Map<string, BoardWeek>()
    for (let i = BOARD_WEEKS - 1; i >= 0; i--) {
      const w = weekOf(new Date(now.getTime() - i * 7 * 86_400_000).toISOString())
      weeks.set(w, { week: w, by_itself: 0, by_person: 0, wrong: 0, share: null })
    }
    for (const e of events) {
      const w = weekOf(e.created_at)
      if (w < firstWeek) continue
      const row = weeks.get(w)
      if (!row) continue
      if (e.feature === 'action_card') {
        if (e.outcome === 'auto') row.by_itself++
        else if (isUndo(e)) row.wrong++
        else if ((DECISION_OUTCOMES as string[]).includes(e.outcome)) row.by_person++
      } else if (e.feature in SELF_ACTING) {
        row.by_itself++
        if (e.outcome !== 'accepted') row.wrong++
      }
    }
    for (const row of weeks.values()) {
      const all = row.by_itself + row.by_person
      row.share = all ? Math.round((Math.max(0, row.by_itself - row.wrong) / all) * 100) : null
    }

    // ── Each kind with a switch: where it stands ──
    const { data: switches } = await db.from('learning_auto_confirm').select('feature, kind, enabled, suggested_at, dismissed_at, off_reason').eq('tenant_id', tenantId)
    const saved = (switches ?? []) as { feature: string; kind: string; enabled: boolean; suggested_at: string | null; dismissed_at: string | null; off_reason: string | null }[]
    const byKind = new Map<string, boolean[]>()
    for (const e of events) {
      if (!SWITCH_FEATURES.has(e.feature) || !e.kind || !(DECISION_OUTCOMES as string[]).includes(e.outcome)) continue
      const key = `${e.feature}|${e.kind}`
      if (!byKind.has(key)) byKind.set(key, [])
      byKind.get(key)!.push(e.outcome === 'accepted')
    }
    for (const s of saved.filter(s => SWITCH_FEATURES.has(s.feature))) if (!byKind.has(`${s.feature}|${s.kind}`)) byKind.set(`${s.feature}|${s.kind}`, [])
    const kinds: BoardKind[] = [...byKind].map(([key, all]) => {
      const [feature, kind] = key.split('|')
      const risk = riskOf(feature, kind)
      const needed = BAR[risk].last
      const recent = all.slice(0, needed)
      const accepted = recent.filter(Boolean).length
      const s = saved.find(x => x.feature === feature && x.kind === kind)
      const go = toGo(risk, all)
      const status: KindStatus = s?.enabled ? 'running' : s?.off_reason ? 'turned_off' : go === 0 ? 'ready' : 'earning'
      return { feature, kind, risk, needed, decided: recent.length, accepted, to_go: s?.enabled ? null : go, status, off_reason: s?.off_reason ?? null }
    })
    const order: Record<KindStatus, number> = { running: 0, ready: 1, earning: 2, turned_off: 3 }
    kinds.sort((a, b) => order[a.status] - order[b.status] || (a.to_go ?? 0) - (b.to_go ?? 0) || b.decided - a.decided)

    // ── What already acts by itself, last 30 days ──
    const month = new Date(now.getTime() - 30 * 86_400_000).toISOString()
    const self_acting = Object.entries(SELF_ACTING).map(([feature, label]) => {
      const rows = events.filter(e => e.feature === feature && e.created_at >= month && e.outcome !== 'instructed')
      const right = rows.filter(e => e.outcome === 'accepted').length
      return { feature, label, done: rows.length, right, corrected: rows.length - right }
    })

    // ── What went wrong lately ──
    const undoEvents = events.filter(e => isUndo(e) && e.created_at >= month).slice(0, 10)
    const ids = [...new Set(undoEvents.map(e => e.source_id).filter((id): id is string => !!id))]
    const { data: cards } = ids.length ? await db.from('action_queue').select('id, title').eq('tenant_id', tenantId).in('id', ids) : { data: [] }
    const titles = new Map(((cards ?? []) as { id: string; title: string }[]).map(c => [c.id, c.title]))
    const undos = undoEvents.map(e => ({
      card_id: e.source_id, title: (e.source_id && titles.get(e.source_id)) || 'A card', at: e.created_at,
      why: e.instruction?.replace(/^Undone — IRC did this by itself and it shouldn't have:?\s*/, '') || null,
    }))

    const { data: reviews } = await db.from('learning_reviews').select('feature, summary').eq('tenant_id', tenantId)
    const held_back = ((reviews ?? []) as { feature: string; summary: { held_back?: { applies_when: string; lesson: string; conflicts?: { why?: string }[] }[] } | null }[])
      .flatMap(r => (r.summary?.held_back ?? []).map(h => ({ feature: r.feature, applies_when: h.applies_when, lesson: h.lesson, why: h.conflicts?.[0]?.why ?? null })))

    const { data: questions } = await db.from('learning_questions').select('id').eq('tenant_id', tenantId).eq('status', 'open').limit(100)

    const settled = await settledLessons(db, tenantId, now).catch(() => [])

    return { weeks: [...weeks.values()], kinds, self_acting, undos, held_back, open_questions: (questions ?? []).length, settled }
  } catch (err) {
    await logError('learning-board', err, { tenantId })
    return empty
  }
}
