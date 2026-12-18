import Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import { trackAi } from '@/lib/health/ai-usage'
import { logError } from '@/lib/health/errors'
import { aiFeature } from '@/lib/jobs/field-app'
import type { DebriefPoint } from '@/lib/learning/debrief'
import { CardError, getCard, type ActionCard } from './cards'
import { resuggestCard, resuggestStep } from './propose'
import { teachFromCard } from './teach'

// Tell IRC on an action card (tech spec §24.8): one box for anything the
// office says about a card, in plain words. A small model reads it beside
// the card's steps and decides what it asks for: nothing changed (it's why
// the card is right or wrong, or how the office works), one step changed,
// or the whole card redone. The change is made by the same functions as
// before (resuggestStep, resuggestCard — which record it as the office's
// instruction), and what was said is always debriefed into takeaways that
// work from the next card on. Said with nothing to change, it's recorded as
// an instruction on the card, as teaching from a card always was.

export const TELL_MODEL = process.env.AI_TELL_MODEL || 'claude-haiku-5-5'

export type TellChange = 'none' | 'step' | 'card'

export type TellResult = {
  change: TellChange
  /** The step that was changed (its summary before) */
  step: string | null
  card: ActionCard | null
  takeaways: DebriefPoint[]
  /** Something to tell the office: why a change it asked for wasn't made */
  note: string | null
}

const ROUTE: Anthropic.Beta.BetaTool = {
  name: 'route',
  description: 'Say what the office\'s words ask to be done to this card. Call it once.',
  input_schema: {
    type: 'object',
    properties: {
      change: {
        type: 'string', enum: ['none', 'step', 'card'],
        description: 'none: nothing on this card should change — the words explain why it is right or wrong, teach how the office works, or are about next time. step: only one step should change (or be taken off). card: more than one step, the title, or what the card does as a whole should change, or steps should be added.',
      },
      step_id: { type: 'string', description: 'With change "step": the id of that step, from the list.' },
    },
    required: ['change'],
    additionalProperties: false,
  },
}

/** Email cards are remade from their conversation; a follow-up or appointment check-in, or a job's card (by its planner), while it's on the list (as the card page) */
export const redoable = (card: Pick<ActionCard, 'source' | 'source_ref' | 'status'>): boolean => {
  const live = ['pending', 'failed', 'queued', 'generating'].includes(card.status)
  return card.source === 'email' ? !!card.source_ref : (card.source === 'followup' || card.source === 'appointment' || card.source === 'plan') && live
}

const openStep = (s: ActionCard['steps'][number]) => s.status !== 'done' && s.status !== 'waiting' && s.status !== 'skipped'

/** The prompt the router reads */
export function routePrompt(card: ActionCard, said: string, pinned: string | null): string {
  const steps = card.steps.map(s => `- id ${s.id}: ${s.summary}${openStep(s) ? '' : ` (${s.status} — can't change)`}`).join('\n') || '(no steps)'
  return [
    `An office worker said this about an action card. Decide what it asks to be done to the card.`,
    `CARD: ${card.title}${card.description ? ` — ${card.description}` : ''}`,
    `STEPS:\n${steps}`,
    pinned ? `They opened this from the step with id ${pinned}, so a change is most likely to that step — unless the words plainly ask for more.` : '',
    `WHAT THEY SAID:\n"""${said}"""`,
    `Praise, "this is right because…", "always/never…" about the future, or how the office works, with no change asked for this card: none. A change to one step: step. Anything bigger: card.`,
  ].filter(Boolean).join('\n\n')
}

export type TellDeps = {
  client?: Pick<Anthropic, 'beta'>
  /** For tests: stand-ins for the functions that remake a card or a step */
  resuggestStep?: typeof resuggestStep
  resuggestCard?: typeof resuggestCard
  teach?: typeof teachFromCard
}

/** What the words ask for. Falls back to none (teach only) when the model can't say */
export async function routeTell(card: ActionCard, said: string, pinned: string | null, tenantId: string, client?: Pick<Anthropic, 'beta'>, insurer?: string | null): Promise<{ change: TellChange; stepId: string | null }> {
  try {
    const ai = client ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    const response = await trackAi({ feature: aiFeature('action-tell', { insurer }), provider: 'anthropic', model: TELL_MODEL, tenantId, jobId: card.job_id ?? undefined }, () => ai.beta.messages.create({
      model: TELL_MODEL,
      max_tokens: 200,
      tools: [ROUTE],
      tool_choice: { type: 'tool', name: ROUTE.name },
      messages: [{ role: 'user', content: routePrompt(card, said, pinned) }],
    }))
    const call = response.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use' && b.name === ROUTE.name)
    const input = (call?.input ?? {}) as { change?: string; step_id?: string }
    if (input.change === 'card') return { change: 'card', stepId: null }
    if (input.change === 'step') {
      const id = card.steps.some(s => s.id === input.step_id && openStep(s)) ? input.step_id! : pinned
      return id ? { change: 'step', stepId: id } : { change: 'card', stepId: null }
    }
    if (input.change !== 'none') await logError('action-tell', new Error('No route in the reply'), { tenantId, detail: { card: card.id } })
    return { change: 'none', stepId: null }
  } catch (err) {
    await logError('action-tell', err, { tenantId, detail: { card: card.id } })
    return { change: 'none', stepId: null }
  }
}

/**
 * Everything said in Tell IRC on a card: changed where it asks for a change,
 * and always taught from. Throws CardError when the card is gone or busy.
 */
export async function tellCard(db: SupabaseClient, tenantId: string, userId: string | null, cardId: string, said: string, opts: { stepId?: string | null } & TellDeps = {}): Promise<TellResult> {
  const text = said.trim()
  if (!text) throw new CardError('Say what to change, or what IRC should learn')
  const card = await getCard(db, tenantId, cardId)
  if (!card) throw new CardError('Card not found', 404)
  if (card.status === 'running' || card.status === 'generating') throw new CardError('That card is busy — try again in a moment', 409)
  const pinned = opts.stepId && card.steps.some(s => s.id === opts.stepId) ? opts.stepId : null

  const open = card.status === 'pending' || card.status === 'failed'
  const { data: job } = card.job_id ? await db.from('jobs').select('insurer').eq('tenant_id', tenantId).eq('id', card.job_id).maybeSingle() : { data: null }
  // A closed card has nothing left to change: what's said about it is teaching
  let { change, stepId } = open && card.steps.length
    ? await routeTell(card, text, pinned, tenantId, opts.client, (job as { insurer: string | null } | null)?.insurer)
    : { change: 'none' as TellChange, stepId: null }

  let note: string | null = null
  if (change !== 'none' && !redoable(card)) {
    note = 'The AI can\'t redo this card — edit the steps yourself (Edit on a step). What you said was kept as a lesson.'
    change = 'none'
    stepId = null
  }

  // What it teaches, from the card as it was; a change records the instruction itself
  const teach = opts.teach ?? teachFromCard
  const takeaways = await teach(db, tenantId, userId, card.id, text, change === 'none' ? {} : { recordEvent: false })
  if (change === 'none') return { change, step: null, card: null, takeaways, note }

  if (change === 'step') {
    const step = card.steps.find(s => s.id === stepId)!
    const updated = await (opts.resuggestStep ?? resuggestStep)(db, tenantId, card.id, step.id, text, userId)
    return { change, step: step.summary, card: updated, takeaways, note }
  }
  const updated = await (opts.resuggestCard ?? resuggestCard)(db, tenantId, { cardId: card.id }, text, userId)
  return { change, step: null, card: updated, takeaways, note }
}
