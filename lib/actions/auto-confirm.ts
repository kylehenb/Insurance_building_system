import type { SupabaseClient } from '@supabase/supabase-js'
import { autoConfirmFor } from '@/lib/learning/auto-confirm'
import { permissionLevel } from '@/lib/permissions/resolve'
import { CATEGORIES, getCard, THEN_TOOL, type ActionCard } from './cards'
import { confirmCard } from './confirm'
import { cardStepKind, FEATURE, STEP_FEATURE } from './learning'
import { AUDIENCE_LABEL, AUDIENCE_TOOLS, stepKind, type Audience } from '@/lib/learning/autonomy'
import { recordAutoRun, type Switch } from './undo-auto'

// Auto-confirm for action cards (tech spec §24.7): when the office has turned
// it on for a card's category, a newly made card's steps run straight away —
// as the person who turned it on, with their permissions (a step at "needs
// approval" waits for approval as usual). Off for every category until
// someone turns it on. Never: a card the user starred themselves, a
// follow-up, a card the AI didn't finish, or one with nothing to do.

/** The kinds an action card can be auto-confirmed by: its category */
export const CARD_KINDS: string[] = CATEGORIES.map(c => c.key)
/** Card kinds in words */
export const KIND_LABELS: Record<string, string> = Object.fromEntries(CATEGORIES.map(c => [c.key, c.label]))

/** Kinds of step (each an action tool a card can carry; a general-purpose email by who it goes to), by name, with what the office reads */
export async function stepKinds(): Promise<{ kind: string; label: string }[]> {
  const { MCP_TOOLS } = await import('@/lib/mcp/tools')
  const { isStepTool } = await import('./propose')
  return MCP_TOOLS.filter(isStepTool).flatMap(t => AUDIENCE_TOOLS.has(t.name)
    ? (Object.keys(AUDIENCE_LABEL) as Audience[]).map(a => ({ kind: stepKind(t.name, a), label: `${t.title} ${AUDIENCE_LABEL[a]}` }))
    : [{ kind: t.name, label: t.title }])
}

/** One card in SPOT_CHECK that could run by itself is left for a person, so its record keeps being tested */
export const SPOT_CHECK = 10

/** Whether this card is the one in SPOT_CHECK held back (steady for a card: the same answer every time it's asked) */
export function isSpotCheck(cardId: string): boolean {
  let h = 0
  for (const ch of cardId) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return h % SPOT_CHECK === 0
}

/** Whether this card may run by itself, whatever the switch says */
export function mayAutoConfirm(card: ActionCard): boolean {
  return card.status === 'pending' && card.source === 'email' && !card.starred_by && !card.error_log
    && card.steps.length > 0 && card.steps.every(s => !s.status)
}

/** Runs a just-made card if its category, or every kind of step on it, is set to auto-confirm. Returns the card if it ran. Never throws */
export async function autoConfirmCard(db: SupabaseClient, tenantId: string, cardId: string): Promise<ActionCard | null> {
  try {
    const card = await getCard(db, tenantId, cardId)
    if (!card || !mayAutoConfirm(card)) return null
    // On for its category, or for every kind of step on it (§24.7)
    let on = await autoConfirmFor(db, tenantId, FEATURE, card.category)
    let switches: Switch[] = [{ feature: FEATURE, kind: card.category }]
    if (!on) {
      // "Then:" steps do nothing themselves: the card they're prepared on is judged in its own right
      const kinds = [...new Set(await Promise.all(card.steps.filter(st => st.tool !== THEN_TOOL).map(st => cardStepKind(db, card, st))))]
      const perStep = await Promise.all(kinds.map(kind => autoConfirmFor(db, tenantId, STEP_FEATURE, kind)))
      on = perStep.length && perStep.every(Boolean) ? perStep[0] : null
      switches = kinds.map(kind => ({ feature: STEP_FEATURE, kind }))
    }
    if (!on) return null
    // A spot check: left for a person, whose decision keeps the record honest
    if (isSpotCheck(card.id)) return null
    // The person it runs as must still be allowed to confirm cards
    if ((await permissionLevel(tenantId, on.userId, 'actions.review')) !== 'allowed') return null
    const done = await confirmCard(tenantId, on.userId, card.id, card.steps.map(s => ({ id: s.id })), { db, auto: true })
    await recordAutoRun(db, done, switches, on.userId)
    // What's next on the job (§26): left for the minute planner as something done, with any "Then:" steps to
    // prepare — not planned here, so one card running by itself can't set off a chain in the same request
    if (done.status === 'done' && done.job_id) {
      const { afterCardText } = await import('@/lib/plans/run')
      await db.rpc('add_job_plan_signal', { p_job: done.job_id, p_tenant: tenantId, p_kind: 'done', p_text: afterCardText(done, 'done').slice(0, 1200) })
    }
    return done
  } catch (err) {
    console.error(`[action-cards] auto-confirm of ${cardId} failed:`, err)
    return null
  }
}
