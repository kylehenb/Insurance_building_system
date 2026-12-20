import type { SupabaseClient } from '@supabase/supabase-js'
import { recordActivity } from '@/lib/activity/log'
import { switchOff } from '@/lib/learning/auto-confirm'
import { recordLearning } from '@/lib/learning/events'
import { nextSendTime, sendHours } from '@/lib/mail/send-hours'
import { CardError, getCard, type ActionCard } from './cards'
import { cardStepKind, FEATURE, STEP_FEATURE, situationText } from './learning'

/** The switch a card run by its type's stage is recorded under (lib/learning/promote.ts) */
const STAGE_SWITCH = 'card_stage'

// The safety net under auto-confirm (tech spec §24.7):
// - a card that runs by itself holds its emails for HOLD_MINUTES (later, if
//   that's outside the office's send hours), so it can still be stopped;
// - each run is recorded (outcome 'auto') with the switches that ran it —
//   never as a decision, so the AI doesn't learn from agreeing with itself;
// - Undo stops any held email still waiting, counts the card and each of
//   its steps against their records, and turns off the switches that ran it.
//   Something that runs by itself and gets it wrong goes straight back to
//   being proposed.

export const HOLD_MINUTES = 15

/** When an email from a card that ran by itself goes: in HOLD_MINUTES, or when send hours next open after that */
export async function autoHoldUntil(db: SupabaseClient, tenantId: string, now = new Date()): Promise<string> {
  const at = new Date(now.getTime() + HOLD_MINUTES * 60_000)
  try {
    return (nextSendTime(at, await sendHours(db, tenantId)) ?? at).toISOString()
  } catch {
    return at.toISOString()
  }
}

/** A switch that ran a card */
export type Switch = { feature: string; kind: string }

/** Records that a card ran by itself, and which switches ran it. Never throws */
export async function recordAutoRun(db: SupabaseClient, card: ActionCard, switches: Switch[], userId: string): Promise<void> {
  await recordLearning(db, {
    tenantId: card.tenant_id, feature: FEATURE, sourceTable: 'action_queue', sourceId: card.id,
    situation: card.situation ?? {}, situationText: situationText(card.situation ?? {}),
    outcome: 'auto', kind: card.category, userId,
    final: { switches, steps: card.steps.map(s => ({ tool: s.tool, summary: s.summary, status: s.status ?? null, held: s.held ?? null })) },
  })
}

/** Whether this card ran by itself */
export const ranByItself = (card: Pick<ActionCard, 'outcome'>) => !!card.outcome?.startsWith('Auto-confirmed')
/** …and hasn't been undone yet */
export const undoable = (card: Pick<ActionCard, 'outcome'>) => ranByItself(card) && !card.outcome!.includes('then undone')

export type UndoResult = {
  card: ActionCard
  /** Emails stopped before they went */
  stopped: string[]
  /** What had already happened and can't be taken back */
  alreadyDone: string[]
  /** The switches turned off, in words */
  switchedOff: Switch[]
}

/**
 * Undoes a card that ran by itself: held emails still waiting are stopped
 * (they stay in Drafts), the card and each of its steps count as wrong, and
 * every switch that ran it is turned off. Logged in the who-did-what log.
 */
export async function undoAutoCard(
  db: SupabaseClient, tenantId: string, userId: string, cardId: string, reason?: string | null,
  /** log: false when the caller logs it (the voice connector logs its tools centrally) */
  { log = true }: { log?: boolean } = {},
): Promise<UndoResult> {
  const card = await getCard(db, tenantId, cardId)
  if (!card) throw new CardError('Card not found', 404)
  if (!ranByItself(card)) throw new CardError('Only a card IRC ran by itself can be undone', 409)
  if (!undoable(card)) throw new CardError('This card has already been undone', 409)

  const why = reason?.trim().slice(0, 500) || null
  const stopped: string[] = []
  const alreadyDone: string[] = []
  const now = new Date().toISOString()

  const steps = []
  for (const s of card.steps) {
    if (s.held) {
      const { data } = await db.from('scheduled_emails').update({ status: 'cancelled', updated_at: now })
        .eq('tenant_id', tenantId).eq('gmail_draft_id', s.held.draft_id).in('status', ['scheduled', 'failed']).select('id')
      if ((data as unknown[] | null)?.length) {
        stopped.push(s.summary)
        steps.push({ ...s, status: 'skipped' as const, result: 'Stopped before it was sent — it\'s in Drafts' })
        continue
      }
    }
    if (s.status === 'done' || s.status === 'waiting') alreadyDone.push(s.summary)
    steps.push(s)
  }

  // Which switches ran it
  const { data: runs } = await db.from('learning_events').select('final').eq('tenant_id', tenantId)
    .eq('feature', FEATURE).eq('source_id', card.id).eq('outcome', 'auto').order('created_at', { ascending: false }).limit(1)
  const switches = (((runs as { final: { switches?: Switch[] } | null }[] | null)?.[0]?.final?.switches) ?? [])
    .filter(sw => typeof sw?.feature === 'string' && typeof sw?.kind === 'string')

  // It was wrong: the card and each of its steps count against their records
  const instruction = `Undone — IRC did this by itself and it shouldn't have${why ? `: ${why}` : ''}`
  await recordLearning(db, {
    tenantId, feature: FEATURE, sourceTable: 'action_queue', sourceId: card.id, situation: card.situation ?? {},
    situationText: situationText(card.situation ?? {}), proposed: (card.ai_steps ?? card.steps).map(s => ({ tool: s.tool, summary: s.summary })),
    changes: [`UNDONE after it ran by itself${stopped.length ? `; stopped: ${stopped.join('; ')}` : ''}${alreadyDone.length ? `; already done: ${alreadyDone.join('; ')}` : ''}`],
    outcome: 'skipped', kind: card.category, userId, instruction,
  })
  for (const s of card.ai_steps ?? card.steps) {
    await recordLearning(db, {
      tenantId, feature: STEP_FEATURE, sourceTable: 'action_queue', sourceId: card.id, situation: card.situation ?? {},
      situationText: s.summary, outcome: 'skipped', kind: await cardStepKind(db, card, s), userId, instruction,
    })
  }

  const switchedOff: Switch[] = []
  for (const sw of switches) {
    const because = `Undone on "${card.title}"${why ? `: ${why}` : ''}`
    // A card that ran on its type's stage (§24.13): the type goes back to the owner checking
    const off = sw.feature === STAGE_SWITCH
      ? await (await import('@/lib/learning/promote')).dropAlone(db, tenantId, sw.kind, userId, because)
      : await switchOff(db, tenantId, sw.feature, sw.kind, userId, because)
    if (off) switchedOff.push(sw)
  }

  const outcome = `Auto-confirmed, then undone${stopped.length ? ` (${stopped.length} email${stopped.length === 1 ? '' : 's'} stopped)` : ''}`
  const { data: saved, error } = await db.from('action_queue').update({ steps, outcome, updated_at: now })
    .eq('tenant_id', tenantId).eq('id', card.id).select('*').single()
  if (error) throw new Error(error.message)

  if (log) await recordActivity({
    tenantId, userId, action: 'actions.review', event: 'undo_auto_card', via: 'app', jobId: card.job_id,
    summary: `Undid "${card.title}", which IRC ran by itself${stopped.length ? ` — stopped ${stopped.join('; ')}` : ''}${switchedOff.length ? ` — turned off running by itself for ${switchedOff.map(sw => sw.kind).join(', ')}` : ''}`,
    detail: why, service: db as never,
  })

  return { card: saved as ActionCard, stopped, alreadyDone, switchedOff }
}

/** What IRC ran by itself since a time (not yet undone), newest first: for the briefing's daily digest. Never throws */
export async function autoRunsSince(db: SupabaseClient, tenantId: string, sinceIso: string): Promise<{ card_id: string; title: string; held: string[] }[]> {
  try {
    const { data } = await db.from('action_queue').select('id, title, outcome, steps, confirmed_at')
      .eq('tenant_id', tenantId).eq('status', 'done').ilike('outcome', 'Auto-confirmed%').gte('confirmed_at', sinceIso)
      .order('confirmed_at', { ascending: false }).limit(20)
    return ((data ?? []) as Pick<ActionCard, 'id' | 'title' | 'outcome' | 'steps'>[])
      .filter(c => undoable(c))
      .map(c => ({ card_id: c.id, title: c.title, held: (c.steps ?? []).filter(s => s.held && new Date(s.held.until) > new Date()).map(s => s.summary) }))
  } catch {
    return []
  }
}
