import type { SupabaseClient } from '@supabase/supabase-js'
import { clearsBar, type Risk } from './autonomy'

// Watch → try → on its own (docs/watch-try-alone-plan.md, tech spec §24.12).
// IRC learns each type of situation the way a new employee would: it watches
// the owner handle it (and privately guesses what it would have done), then
// tries it with the owner checking, then does it on its own. Each type moves
// up separately, and only when the owner says yes; it drops back by itself
// when it starts getting things wrong.

/** The types of situation a job's card can be about: what the job needs now */
export const SITUATION_TYPES = [
  'new_order', 'book_inspection', 'report_quote', 'insurer_request', 'quote_decision',
  'paperwork_signed', 'book_trades', 'trade_update', 'insured_update', 'works_complete',
  'invoicing', 'trade_invoice', 'complaint', 'other',
] as const
export type SituationType = typeof SITUATION_TYPES[number]

export const SITUATION_LABELS: Record<SituationType, string> = {
  new_order: 'A new order or job',
  book_inspection: 'Booking the inspection',
  report_quote: 'The report and quote',
  insurer_request: 'The insurer asking for something',
  quote_decision: 'The insurer\'s decision on the quote',
  paperwork_signed: 'Paperwork signed',
  book_trades: 'Booking the trades',
  trade_update: 'A trade\'s reply or update',
  insured_update: 'The homeowner asking or needing an update',
  works_complete: 'Works finished',
  invoicing: 'Invoicing the insurer',
  trade_invoice: 'A trade\'s invoice',
  complaint: 'A complaint or pressure',
  other: 'Anything else',
}

/** For the planner's tool: each type and when it fits */
export const SITUATION_HINTS: Record<SituationType, string> = {
  new_order: 'a new order or job has come in',
  book_inspection: 'the inspection needs booking or rebooking',
  report_quote: 'the report or quote needs writing, fixing or submitting',
  insurer_request: 'the insurer or assessor asked for something (info, photos, an update)',
  quote_decision: 'the insurer approved, declined or queried the quote',
  paperwork_signed: 'the homeowner signed the paperwork or paid the excess',
  book_trades: 'trades need allocating, booking or rearranging',
  trade_update: 'a trade replied, gave a date, or needs an answer',
  insured_update: 'the homeowner asked something or needs telling something',
  works_complete: 'the works are finished: sign-off, completion paperwork',
  invoicing: 'the insurer or report fee needs invoicing',
  trade_invoice: 'a trade or supplier invoice came in',
  complaint: 'a complaint, or the insurer or homeowner chasing hard',
  other: 'none of these',
}

export const isSituationType = (v: unknown): v is SituationType => (SITUATION_TYPES as readonly string[]).includes(v as string)

export const STAGES = ['watch', 'supervised', 'alone'] as const
export type Stage = typeof STAGES[number]
export const STAGE_LABELS: Record<Stage, string> = { watch: 'Watching', supervised: 'Trying, you check', alone: 'On its own' }

/** How risky a type is when it runs alone: the bar it must clear (lib/learning/autonomy.ts) */
export const TYPE_RISK: Record<SituationType, Risk> = {
  new_order: 'medium', book_inspection: 'high', report_quote: 'high', insurer_request: 'high', quote_decision: 'high',
  paperwork_signed: 'medium', book_trades: 'medium', trade_update: 'medium', insured_update: 'high', works_complete: 'high',
  invoicing: 'high', trade_invoice: 'high', complaint: 'high', other: 'high',
}

/** A graded guess (watch) or a supervised attempt: how right IRC was */
export type Grade = 'right' | 'close' | 'wrong'
export const GRADES: Grade[] = ['right', 'close', 'wrong']

/** The owner's bar to start trying: right or close in 2 of the last 3 */
export const TRY_BAR = { last: 3, good: 2 }

/** An offer the owner turned down isn't made again for this long */
export const OFFER_AGAIN_DAYS = 7

/** Whether the latest grades (newest first) clear the bar to start trying */
export function readyToTry(grades: Grade[]): boolean {
  const last = grades.slice(0, TRY_BAR.last)
  return last.length >= TRY_BAR.last && last.filter(g => g !== 'wrong').length >= TRY_BAR.good
}

/** Whether supervised attempts (newest first) have slipped below the bar: back to watching */
export function slippedBack(grades: Grade[]): boolean {
  const last = grades.slice(0, TRY_BAR.last)
  return last.length >= TRY_BAR.last && last.filter(g => g !== 'wrong').length < TRY_BAR.good
}

/** Whether supervised attempts (newest first; right = sent untouched) clear the type's bar to run alone */
export function readyAlone(type: SituationType, grades: Grade[]): boolean {
  const risk = TYPE_RISK[type]
  const bar = { low: 10, medium: 20, high: 40 }[risk]
  const last = grades.slice(0, bar)
  return clearsBar(risk, last.filter(g => g === 'right').length, last.length)
}

export type StageRow = {
  tenant_id: string
  situation_type: SituationType
  stage: Stage
  /** IRC asked to move it up; offered_stage is what to */
  offered_at: string | null
  offered_stage: Stage | null
  /** The owner said not yet */
  declined_at: string | null
  changed_at: string | null
  changed_by: string | null
  /** Why it last moved (dropping back says why) */
  note: string | null
}

/** Each type's stage for a company (watch when there's no row) */
export async function stagesFor(db: SupabaseClient, tenantId: string): Promise<Record<SituationType, StageRow>> {
  const { data } = await db.from('card_stages').select('tenant_id, situation_type, stage, offered_at, offered_stage, declined_at, changed_at, changed_by, note').eq('tenant_id', tenantId)
  const rows = (data as StageRow[] | null) ?? []
  const found = (t: SituationType) => {
    const r = rows.find(x => x.situation_type === t)
    // A row made by an offer alone is still at watch
    return r ? { ...r, stage: (STAGES as readonly string[]).includes(r.stage) ? r.stage : 'watch' as Stage } : null
  }
  return Object.fromEntries(SITUATION_TYPES.map(t => [t, found(t) ?? {
    tenant_id: tenantId, situation_type: t, stage: 'watch', offered_at: null, offered_stage: null, declined_at: null, changed_at: null, changed_by: null, note: null,
  }])) as Record<SituationType, StageRow>
}

/** One type's stage (watch when unknown) */
export async function stageOf(db: SupabaseClient, tenantId: string, type: string | null | undefined): Promise<Stage> {
  if (!isSituationType(type)) return 'watch'
  const { data } = await db.from('card_stages').select('stage').eq('tenant_id', tenantId).eq('situation_type', type).maybeSingle()
  const stage = (data as { stage: string } | null)?.stage
  return (STAGES as readonly string[]).includes(stage ?? '') ? stage as Stage : 'watch'
}

/** Saves a type's stage (and clears any offer) */
export async function setStage(db: SupabaseClient, tenantId: string, type: SituationType, stage: Stage, by: string | null, note: string | null, at = new Date()): Promise<void> {
  await db.from('card_stages').upsert({
    tenant_id: tenantId, situation_type: type, stage, changed_at: at.toISOString(), changed_by: by, note,
    offered_at: null, offered_stage: null,
  }, { onConflict: 'tenant_id,situation_type' })
}
