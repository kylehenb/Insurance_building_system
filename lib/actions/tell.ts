import Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import { trackAi } from '@/lib/health/ai-usage'
import { logError } from '@/lib/health/errors'
import { aiFeature } from '@/lib/jobs/field-app'
import type { DebriefPoint } from '@/lib/learning/debrief'
import { addJobNote } from '@/lib/communications/notes'
import { CardError, getCard, skipCard, type ActionCard } from './cards'
import { resuggestCard, resuggestStep } from './propose'
import { teachFromCard } from './teach'

// Tell IRC on an action card (tech spec §24.8): the card's one box for
// anything the office says about it, typed or dictated, in plain words — and
// one message can hold several things. A small model reads it beside the
// card and its steps and sorts out what it holds:
// - news about the job the system can't know (rang them, they're away till
//   Friday): kept as a note on the job;
// - the card being dealt with or not needed: the card is closed;
// - a change: one step (in its place), or several steps / the whole card;
// - and what it teaches, which is always debriefed into takeaways that work
//   from the next card on.
// A job's card with news on it is redone straight away by its planner, so
// it reads from the job as it now is. The changes are made by the same
// functions as before (resuggestStep, resuggestCard — which record the
// instruction); said with nothing to change, it's recorded as an instruction
// on the card, as teaching from a card always was.

export const TELL_MODEL = process.env.AI_TELL_MODEL || 'claude-haiku-5-5'

export type TellChange = 'none' | 'step' | 'card' | 'closed'

export type TellResult = {
  change: TellChange
  /** The step that was changed (its summary before) */
  step: string | null
  card: ActionCard | null
  takeaways: DebriefPoint[]
  /** Something to tell the office: why something it asked for wasn't done */
  note: string | null
  /** The news kept as a note on the job */
  noted: string | null
}

const ROUTE: Anthropic.Beta.BetaTool = {
  name: 'route',
  description: 'Sort out what the office\'s words hold for this card. Call it once. One message can hold several of these.',
  input_schema: {
    type: 'object',
    properties: {
      job_note: {
        type: 'string',
        description: 'News about the job the system can\'t know — something the office did or found out (a phone call, a visit, what someone said, extra details) — written as a short job note in the office\'s words, e.g. "Rang Dave — away until Fri 12th, access after that." Empty when there is none. Not instructions for the card, and not how the office works in general.',
      },
      card_done: { type: 'boolean', description: 'True only when the words say this card is dealt with or not needed at all (e.g. "sorted that by phone", "ignore this"), with nothing on it still to do.' },
      change: {
        type: 'string', enum: ['none', 'step', 'card'],
        description: 'none: nothing on this card should change (the words are news, why it is right or wrong, how the office works, or about next time). step: exactly one step should change or be taken off. card: more than one step, the title, what the card says or does should change, or steps should be added.',
      },
      step_id: { type: 'string', description: 'With change "step": the id of that step, from the list.' },
    },
    required: ['change'],
    additionalProperties: false,
  },
}

export type Routed = { change: 'none' | 'step' | 'card'; stepId: string | null; jobNote: string | null; done: boolean }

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
    `An office worker said this about an action card, typed or dictated. Sort out what it holds: news about the job to keep as a note, whether the card is now dealt with, what to change on the card. (What it teaches for next time is taken from it separately.)`,
    `CARD: ${card.title}${card.description ? ` — ${card.description}` : ''}`,
    `STEPS:\n${steps}`,
    pinned ? `They said it about the step with id ${pinned}, so a change is most likely to that step — unless the words plainly ask for more.` : '',
    `WHAT THEY SAID:\n"""${said}"""`,
    `Praise, "this is right because…", "always/never…" about the future, or how the office works, with no change asked for this card: change none. A change to one step: step. Anything bigger, or several steps: card. Something they did or found out about the job: job_note, as well as any change.`,
  ].filter(Boolean).join('\n\n')
}

export type TellDeps = {
  client?: Pick<Anthropic, 'beta'>
  /** For tests: stand-ins for the functions that remake a card or a step */
  resuggestStep?: typeof resuggestStep
  resuggestCard?: typeof resuggestCard
  teach?: typeof teachFromCard
  addNote?: typeof addJobNote
  skip?: typeof skipCard
}

/** What the words hold. Falls back to none (teach only) when the model can't say */
export async function routeTell(card: ActionCard, said: string, pinned: string | null, tenantId: string, client?: Pick<Anthropic, 'beta'>, insurer?: string | null): Promise<Routed> {
  const nothing: Routed = { change: 'none', stepId: null, jobNote: null, done: false }
  try {
    const ai = client ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    const response = await trackAi({ feature: aiFeature('action-tell', { insurer }), provider: 'anthropic', model: TELL_MODEL, tenantId, jobId: card.job_id ?? undefined }, () => ai.beta.messages.create({
      model: TELL_MODEL,
      max_tokens: 500,
      tools: [ROUTE],
      tool_choice: { type: 'tool', name: ROUTE.name },
      messages: [{ role: 'user', content: routePrompt(card, said, pinned) }],
    }))
    const call = response.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use' && b.name === ROUTE.name)
    const input = (call?.input ?? {}) as { change?: string; step_id?: string; job_note?: unknown; card_done?: unknown }
    const jobNote = typeof input.job_note === 'string' && input.job_note.trim() ? input.job_note.trim().slice(0, 2000) : null
    const done = input.card_done === true
    if (input.change === 'card') return { change: 'card', stepId: null, jobNote, done }
    if (input.change === 'step') {
      const id = card.steps.some(s => s.id === input.step_id && openStep(s)) ? input.step_id! : pinned
      return id ? { change: 'step', stepId: id, jobNote, done } : { change: 'card', stepId: null, jobNote, done }
    }
    if (input.change !== 'none') await logError('action-tell', new Error('No route in the reply'), { tenantId, detail: { card: card.id } })
    return { ...nothing, jobNote, done }
  } catch (err) {
    await logError('action-tell', err, { tenantId, detail: { card: card.id } })
    return nothing
  }
}

/**
 * Everything said in Tell IRC on a card: the news kept on the job, the card
 * closed or changed where that's asked for, and always taught from. Throws
 * CardError when the card is gone or busy.
 */
export async function tellCard(db: SupabaseClient, tenantId: string, userId: string | null, cardId: string, said: string, opts: { stepId?: string | null; mayNote?: boolean } & TellDeps = {}): Promise<TellResult> {
  const text = said.trim()
  if (!text) throw new CardError('Say what to change, what happened, or what IRC should learn')
  const card = await getCard(db, tenantId, cardId)
  if (!card) throw new CardError('Card not found', 404)
  if (card.status === 'running' || card.status === 'generating') throw new CardError('That card is busy — try again in a moment', 409)
  const pinned = opts.stepId && card.steps.some(s => s.id === opts.stepId) ? opts.stepId : null

  const open = card.status === 'pending' || card.status === 'failed'
  // A watched job card: what IRC would have done is frozen as its guess before the owner's words change it (lib/learning/guesses.ts)
  if (open && card.source === 'plan' && card.job_id) {
    const { snapshotGuess } = await import('@/lib/learning/guesses')
    await snapshotGuess(db, { tenantId, jobId: card.job_id, card })
  }
  const { data: job } = card.job_id ? await db.from('jobs').select('insurer').eq('tenant_id', tenantId).eq('id', card.job_id).maybeSingle() : { data: null }
  // Nothing to ask about a closed card that isn't on a job: it's teaching
  const routed: Routed = open || card.job_id
    ? await routeTell(card, text, pinned, tenantId, opts.client, (job as { insurer: string | null } | null)?.insurer)
    : { change: 'none', stepId: null, jobNote: null, done: false }
  // A closed card has nothing left to change: what's said about it is news and teaching
  let change: TellChange = open && card.steps.length ? routed.change : 'none'
  let stepId = change === 'step' ? routed.stepId : null
  const notes: string[] = []

  // The news, on the job
  let noted: string | null = null
  if (routed.jobNote && card.job_id) {
    if (opts.mayNote === false) notes.push('Not kept on the job: you can\'t add job notes.')
    else {
      try {
        await (opts.addNote ?? addJobNote)(db as never, { tenantId, userId, jobId: card.job_id, note: routed.jobNote, source: 'app' })
        noted = routed.jobNote
      } catch (err) {
        await logError('action-tell', err, { tenantId, detail: { card: card.id, step: 'job note' } })
        notes.push('The note couldn\'t be added to the job.')
      }
    }
  }

  // Dealt with: the card goes, as Clear "done another way"
  if (routed.done && open && userId) {
    const takeaways = await (opts.teach ?? teachFromCard)(db, tenantId, userId, card.id, text, {})
    const closed = await (opts.skip ?? skipCard)(db, tenantId, card.id, userId, 'done_elsewhere')
    if (closed) {
      const after = await getCard(db, tenantId, card.id)
      if (after) {
        const { discardStepDrafts } = await import('./steps')
        await discardStepDrafts(after, db).catch(() => {})
      }
      return { change: 'closed', step: null, card: after, takeaways, note: notes.join(' ') || null, noted }
    }
  }

  // News on a job's card: its planner redoes the card now, from the job as it is
  if (noted && change === 'none' && open && card.source === 'plan') change = 'card'

  if (change !== 'none' && !redoable(card)) {
    notes.push('The AI can\'t redo this card — edit the steps yourself (Edit on a step). What you said was kept as a lesson.')
    change = 'none'
    stepId = null
  }

  // What it teaches, from the card as it was; a change records the instruction itself
  const teach = opts.teach ?? teachFromCard
  const takeaways = await teach(db, tenantId, userId, card.id, text, change === 'none' ? {} : { recordEvent: false })
  const note = notes.join(' ') || null
  if (change === 'none') return { change, step: null, card: null, takeaways, note, noted }

  if (change === 'step') {
    const step = card.steps.find(s => s.id === stepId)!
    const updated = await (opts.resuggestStep ?? resuggestStep)(db, tenantId, card.id, step.id, text, userId)
    return { change, step: step.summary, card: updated, takeaways, note, noted }
  }
  const updated = await (opts.resuggestCard ?? resuggestCard)(db, tenantId, { cardId: card.id }, text, userId)
  return { change, step: null, card: updated, takeaways, note, noted }
}
