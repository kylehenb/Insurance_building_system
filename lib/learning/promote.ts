import type { SupabaseClient } from '@supabase/supabase-js'
import { logError } from '@/lib/health/errors'
import {
  OFFER_AGAIN_DAYS, SITUATION_LABELS, SITUATION_TYPES, STAGE_LABELS, isSituationType, readyAlone, readyToTry, setStage, slippedBack, stagesFor,
  type Grade, type SituationType, type Stage, type StageRow,
} from './stages'

// Moving a type of situation up or down (tech spec §24.13): IRC offers to
// start trying a type once its private guesses are good enough, and to do it
// on its own after a run of supervised cards sent untouched; the owner says
// yes or not yet. It drops a type back by itself when it starts getting it
// wrong, and says so. Each offer and drop goes to the owner's phone straight
// away (the Phone tab's notifications) and into the briefing.

/** The switch a card run by its type's stage is recorded under (lib/actions/undo-auto.ts): undoing it drops the type back */
export const STAGE_SWITCH = 'card_stage'

const DAY_MS = 86_400_000

type GradeRow = { situation_type: string; stage: string; grade: Grade; graded_at: string }

/** Each type's graded guesses and attempts, newest first, by stage */
async function gradesFor(db: SupabaseClient, tenantId: string): Promise<Map<string, GradeRow[]>> {
  const { data } = await db.from('card_guesses').select('situation_type, stage, grade, graded_at')
    .eq('tenant_id', tenantId).not('grade', 'is', null).order('graded_at', { ascending: false }).limit(1000)
  const out = new Map<string, GradeRow[]>()
  for (const r of (data as GradeRow[] | null) ?? []) {
    if (!r.grade) continue
    const list = out.get(r.situation_type) ?? []
    list.push(r)
    out.set(r.situation_type, list)
  }
  return out
}

const count = (gs: Grade[], n: number) => {
  const last = gs.slice(0, n)
  return { good: last.filter(g => g !== 'wrong').length, right: last.filter(g => g === 'right').length, of: last.length }
}

/** What IRC tells the owner when it asks to move a type up */
export function offerText(type: SituationType, to: Stage, gs: Grade[]): string {
  const label = SITUATION_LABELS[type].toLowerCase()
  if (to === 'supervised') {
    const c = count(gs, 3)
    return `IRC thinks it can start preparing "${label}" jobs: its private guess was right or close ${c.good} of the last ${c.of} times. Each card would come ready to check, and nothing goes without your OK. Start trying?`
  }
  const c = count(gs, 40)
  return `IRC has prepared ${c.right} of the last ${c.of} "${label}" cards that went untouched. Let it do these on its own? They'd show in Done for you with Undo, and one in ten still comes to you.`
}

export type StageChange = { type: SituationType; what: 'offered' | 'dropped'; to: Stage; text: string }

/**
 * Looks at each type's grades and makes the offers and drops they call for.
 * Called after each grade. Returns what changed. Never throws.
 */
export async function reviewStages(db: SupabaseClient, tenantId: string, at = new Date()): Promise<StageChange[]> {
  const out: StageChange[] = []
  try {
    const [stages, grades] = await Promise.all([stagesFor(db, tenantId), gradesFor(db, tenantId)])
    for (const type of SITUATION_TYPES) {
      const row = stages[type]
      const rows = grades.get(type) ?? []
      // Only what's been graded at the stage it's at, since it got there
      const since = (r: GradeRow) => !row.changed_at || r.graded_at >= row.changed_at
      const watched = rows.filter(r => r.stage === 'watch').map(r => r.grade)
      const tried = rows.filter(r => r.stage === 'supervised' && since(r)).map(r => r.grade)
      const recentlyDeclined = row.declined_at && at.getTime() - Date.parse(row.declined_at) < OFFER_AGAIN_DAYS * DAY_MS
      const canOffer = !row.offered_at && !recentlyDeclined

      if (row.stage === 'watch' && canOffer && readyToTry(watched)) {
        out.push(await offer(db, tenantId, type, 'supervised', offerText(type, 'supervised', watched), at))
      } else if (row.stage === 'supervised' && slippedBack(tried)) {
        const c = count(tried, 3)
        const text = `IRC has gone back to watching "${SITUATION_LABELS[type].toLowerCase()}" jobs: only ${c.good} of its last ${c.of} prepared cards went out right or with a small change. It'll ask again once its guesses are good.`
        await setStage(db, tenantId, type, 'watch', null, text, at)
        out.push({ type, what: 'dropped', to: 'watch', text })
      } else if (row.stage === 'supervised' && canOffer && readyAlone(type, tried)) {
        out.push(await offer(db, tenantId, type, 'alone', offerText(type, 'alone', tried), at))
      }
    }
    for (const c of out) await notifyStage(db, tenantId, c)
  } catch (err) {
    await logError('card-stages', err, { tenantId })
  }
  return out
}

async function offer(db: SupabaseClient, tenantId: string, type: SituationType, to: Stage, text: string, at: Date): Promise<StageChange> {
  await db.from('card_stages').upsert({ tenant_id: tenantId, situation_type: type, offered_at: at.toISOString(), offered_stage: to, note: text }, { onConflict: 'tenant_id,situation_type' })
  return { type, what: 'offered', to, text }
}

async function notifyStage(db: SupabaseClient, tenantId: string, c: StageChange): Promise<void> {
  const { notifyPhoneUsers } = await import('@/lib/phone/push')
  await notifyPhoneUsers(db as never, tenantId, 'actions.review', {
    title: c.what === 'offered' ? (c.to === 'alone' ? 'IRC wants to do these on its own' : 'IRC wants to start trying') : 'IRC is watching again',
    body: c.text, url: '/m/actions', tag: `stage-${c.type}`,
  })
}

/** Offers waiting on the owner, for the briefing and the voice tools */
export async function openOffers(db: SupabaseClient, tenantId: string): Promise<(StageRow & { situation_type: SituationType })[]> {
  const stages = await stagesFor(db, tenantId)
  return SITUATION_TYPES.map(t => stages[t]).filter(r => r.offered_at && r.offered_stage)
}

export type DecideResult = { type: SituationType; stage: Stage; text: string }

/**
 * The owner's word on a type: yes or not yet to an open offer, or a stage set
 * outright ("stop doing insurer emails yourself", "start trying trade
 * bookings"). Moving up without an offer is allowed: it's the owner's call.
 */
export async function decideStage(db: SupabaseClient, tenantId: string, userId: string, type: string, choice: { accept: boolean } | { stage: Stage }, at = new Date()): Promise<DecideResult> {
  if (!isSituationType(type)) throw new Error(`Unknown kind of job: ${type}`)
  const row = (await stagesFor(db, tenantId))[type]
  const label = SITUATION_LABELS[type].toLowerCase()
  if ('accept' in choice) {
    if (!row.offered_stage) throw new Error(`IRC hasn't asked about "${label}" jobs. Say which stage you want instead.`)
    if (!choice.accept) {
      await db.from('card_stages').upsert({ tenant_id: tenantId, situation_type: type, offered_at: null, offered_stage: null, declined_at: at.toISOString() }, { onConflict: 'tenant_id,situation_type' })
      return { type, stage: row.stage, text: `OK, IRC keeps ${row.stage === 'watch' ? 'watching' : 'preparing'} "${label}" jobs. It won't ask again for a week.` }
    }
    const to = row.offered_stage
    await setStage(db, tenantId, type, to, userId, `The owner said yes to ${STAGE_LABELS[to].toLowerCase()}`, at)
    return { type, stage: to, text: stageNowText(type, to) }
  }
  await setStage(db, tenantId, type, choice.stage, userId, `Set by the owner: ${STAGE_LABELS[choice.stage].toLowerCase()}`, at)
  return { type, stage: choice.stage, text: stageNowText(type, choice.stage) }
}

export function stageNowText(type: SituationType, stage: Stage): string {
  const label = SITUATION_LABELS[type].toLowerCase()
  return stage === 'alone' ? `IRC now does "${label}" jobs on its own. They show in Done for you with Undo, and undoing one puts it back to you checking.`
    : stage === 'supervised' ? `IRC now prepares "${label}" jobs for you to check. You'll get a notification as each one is ready.`
    : `IRC is watching "${label}" jobs again: you say what to do, and it learns.`
}

/** An undone card that ran on its type's stage: the type goes back to the owner checking. Returns whether it moved */
export async function dropAlone(db: SupabaseClient, tenantId: string, type: string, userId: string | null, why: string): Promise<boolean> {
  if (!isSituationType(type)) return false
  const row = (await stagesFor(db, tenantId))[type]
  if (row.stage !== 'alone') return false
  await setStage(db, tenantId, type, 'supervised', userId || null, why)
  return true
}

/** Each type's stage and record in words, for the voice tool */
export async function stageReport(db: SupabaseClient, tenantId: string): Promise<{ type: SituationType; label: string; stage: Stage; offered: Stage | null; watched: string; tried: string; note: string | null }[]> {
  const [stages, grades] = await Promise.all([stagesFor(db, tenantId), gradesFor(db, tenantId)])
  return SITUATION_TYPES.map(type => {
    const row = stages[type]
    const rows = grades.get(type) ?? []
    const w = count(rows.filter(r => r.stage === 'watch').map(r => r.grade), 10)
    const t = count(rows.filter(r => r.stage === 'supervised').map(r => r.grade), 20)
    return {
      type, label: SITUATION_LABELS[type], stage: row.stage, offered: row.offered_stage, note: row.note,
      watched: w.of ? `guess right or close ${w.good} of the last ${w.of}` : 'no guesses graded yet',
      tried: t.of ? `${t.right} of the last ${t.of} prepared cards sent untouched` : '',
    }
  })
}
