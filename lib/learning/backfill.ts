import type { SupabaseClient } from '@supabase/supabase-js'
import type { ActionCard } from '@/lib/actions/cards'
import { CARD_COLUMNS } from '@/lib/actions/cards'
import { cardStepKind, FEATURE as CARD_FEATURE, SKIP_REASONS, STEP_FEATURE, stepOutcomes } from '@/lib/actions/learning'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { logError } from '@/lib/health/errors'
import { recordLearning } from './events'

// Back-fill from history (tech spec §24.5, "A head start from history"): card
// decisions made before each step got its own record (26 Nov 2026) are
// broken into step records now, by exactly the rules used today
// (stepOutcomes) — a step run unchanged is accepted, changed is edited, not
// run or on a cleared card is skipped; a card cleared as "done another way"
// says nothing about its steps. Each is dated when the card was decided, so
// it sits behind every newer decision in a kind's track record, and marked
// backfilled. Nothing is guessed: cards with no record of the AI's own steps,
// or never decided (replied from Mail, found already done), are left out, as
// is Midcity. Safe to run again: a card with step records is never redone.

const END_OUTCOMES = ['accepted', 'edited', 'skipped']
const CHUNK = 100
/** Cards that are finished with: one still open may yet change */
const CLOSED = new Set<string>(['done', 'skipped', 'no_action'])

export type BackfillResult = { cards: number; steps: number; kinds: string[] }

type CardEvent = { source_id: string | null; outcome: string; instruction: string | null; user_id: string | null; created_at: string }

/** Breaks past card decisions with no step records into step records. Never throws */
export async function backfillStepRecords(db: SupabaseClient, tenantId: string): Promise<BackfillResult> {
  const out: BackfillResult = { cards: 0, steps: 0, kinds: [] }
  try {
    const [{ data: decided, error }, { data: stepped }] = await Promise.all([
      db.from('learning_events').select('source_id, outcome, instruction, user_id, created_at')
        .eq('tenant_id', tenantId).eq('feature', CARD_FEATURE).in('outcome', END_OUTCOMES)
        .order('created_at', { ascending: false }).limit(5000),
      db.from('learning_events').select('source_id').eq('tenant_id', tenantId).eq('feature', STEP_FEATURE).limit(20_000),
    ])
    if (error) throw new Error(error.message)
    const done = new Set(((stepped ?? []) as { source_id: string | null }[]).map(r => r.source_id))
    // Each card's last decision is how it ended
    const ended = new Map<string, CardEvent>()
    for (const e of (decided ?? []) as CardEvent[]) if (e.source_id && !done.has(e.source_id) && !ended.has(e.source_id)) ended.set(e.source_id, e)
    const ids = [...ended.keys()]
    const kinds = new Set<string>()
    for (let i = 0; i < ids.length; i += CHUNK) {
      const { data: rows } = await db.from('action_queue').select(CARD_COLUMNS).eq('tenant_id', tenantId).in('id', ids.slice(i, i + CHUNK))
      for (const card of (rows ?? []) as ActionCard[]) {
        const e = ended.get(card.id)!
        if (!card.ai_steps?.length || !Array.isArray(card.steps)) continue
        if (!CLOSED.has(card.status)) continue
        if (card.situation?.insurer === FIELD_APP_INSURER) continue
        if (e.instruction === SKIP_REASONS.done_elsewhere) continue
        const outcomes = stepOutcomes(card, e.outcome === 'skipped' ? 'skipped' : 'confirmed')
        for (const { step, outcome } of outcomes) {
          const kind = await cardStepKind(db, card, step)
          kinds.add(kind)
          await recordLearning(db, {
            tenantId, feature: STEP_FEATURE, sourceTable: 'action_queue', sourceId: card.id,
            situation: { ...(card.situation ?? {}), backfilled: 'yes' }, situationText: step.summary,
            outcome, kind, userId: e.user_id, at: e.created_at,
          })
          out.steps++
        }
        if (outcomes.length) out.cards++
      }
    }
    out.kinds = [...kinds]
    return out
  } catch (err) {
    await logError('learning-backfill', err, { tenantId })
    return out
  }
}
