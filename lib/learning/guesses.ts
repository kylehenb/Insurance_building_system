import Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ActionCard, CardStep } from '@/lib/actions/cards'
import { trackAi } from '@/lib/health/ai-usage'
import { logError } from '@/lib/health/errors'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { recordLearning, type LearningOutcome, type Situation } from './events'
import { isSituationType, stageOf, type Grade, type SituationType } from './stages'

// IRC's private guess (tech spec §24.12, docs/watch-try-alone-plan.md). While
// a type of situation is being watched, the job's card shows only what's going
// on; the steps IRC would have taken stay hidden. When the office first does
// something on the job while the card is open — by voice in the Claude app,
// or in the app — those steps are frozen as IRC's guess (the card itself is
// rewritten as the job moves on). Once the job has gone quiet, the guess is
// graded against what the office actually did: right, close or wrong. Each
// grade is a learning case — the situation, IRC's guess, what was done and
// what the owner said — so a whole voice session teaches the planner, and the
// grades are the type's track record towards trying it itself.

export const GUESS_FEATURE = 'card_guess'
export const GRADE_FEATURE = 'card-guess-grade'
export const GRADE_MODEL = process.env.AI_GUESS_MODEL || 'claude-haiku-5-5'

/** A guess is graded once the office has done nothing more on the job for this long */
export const QUIET_MS = 30 * 60_000
/** Guesses graded a run */
const PER_RUN = 5
/** What the office did on the job, at most, to grade against */
const MAX_ACTIONS = 20

/** A step as a guess keeps it: what it does, and the details that matter (who to, the email itself) */
export type GuessStep = { tool: string; summary: string; args: Record<string, unknown> }

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

export function guessSteps(steps: CardStep[]): GuessStep[] {
  return steps.filter(s => !s.ran_at && s.status !== 'done' && s.status !== 'skipped').map(s => {
    const a = s.draft ? { ...s.args, to: s.draft.to, cc: s.draft.cc, subject: s.draft.subject, body: s.draft.html } : s.args
    const args = Object.fromEntries(Object.entries(a ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => [k, typeof v === 'string' ? clip(v, 1500) : v]))
    return { tool: s.tool, summary: s.summary, args }
  })
}

type OpenGuess = { id: string; last_action_at: string | null }
type GuessCard = Pick<ActionCard, 'id' | 'title' | 'steps' | 'ai_steps' | 'situation' | 'created_at'>

/**
 * The office did something on a job: freeze the job's card as IRC's guess, if
 * its type is being watched and there isn't one open already (or keep the
 * open one's clock running). Called before the card compares itself with what
 * was done (lib/learning/observed.ts). Never throws.
 */
export async function snapshotGuess(db: SupabaseClient, p: { tenantId: string; jobId: string; at?: Date; card?: GuessCard }): Promise<'taken' | 'extended' | 'none'> {
  const at = (p.at ?? new Date()).toISOString()
  try {
    const { data: openRows } = await db.from('card_guesses').select('id, last_action_at')
      .eq('tenant_id', p.tenantId).eq('job_id', p.jobId).is('graded_at', null).limit(1)
    const openGuess = ((openRows as OpenGuess[] | null) ?? [])[0]
    if (openGuess) {
      await db.from('card_guesses').update({ last_action_at: at }).eq('id', openGuess.id)
      return 'extended'
    }
    // The card being decided on (given), or the job's open card
    let card = p.card
    if (!card) {
      const { data: cards } = await db.from('action_queue').select('id, title, steps, ai_steps, situation, status, source, source_ref, created_at')
        .eq('tenant_id', p.tenantId).eq('job_id', p.jobId).eq('source', 'plan').in('status', ['pending', 'failed']).limit(1)
      card = ((cards as GuessCard[] | null) ?? [])[0]
    }
    if (!card || card.created_at > at) return 'none'
    const type = card.situation?.type
    // Only a watched type has a private guess: a supervised card is judged by what's done with it (lib/actions/learning.ts)
    if ((await stageOf(db, p.tenantId, type)) !== 'watch') return 'none'
    await db.from('card_guesses').insert({
      tenant_id: p.tenantId, job_id: p.jobId, card_id: card.id,
      situation_type: isSituationType(type) ? type : 'other', stage: 'watch',
      situation_line: card.situation?.line ?? null, title: card.title, situation: card.situation ?? {},
      // As IRC wrote them: a step the office already changed or ran is still IRC's guess as it was
      steps: guessSteps(card.ai_steps ?? card.steps ?? []), seen: card.situation?.guess_seen === 'yes',
      taken_at: at, last_action_at: at,
    })
    return 'taken'
  } catch (err) {
    await logError('card-guess', err, { tenantId: p.tenantId, jobId: p.jobId })
    return 'none'
  }
}

type GuessRow = {
  id: string; tenant_id: string; job_id: string; card_id: string | null; situation_type: string; situation_line: string | null
  title: string | null; situation: Situation | null; steps: GuessStep[]; seen: boolean; taken_at: string; last_action_at: string | null
}

type ActionRow = { kind: string | null; situation_text: string | null; final: { event?: string; facts?: Record<string, unknown> } | null; instruction: string | null; created_at: string }

/** What the office did, as the grader reads it */
export function actionLine(a: ActionRow): string {
  const facts = a.final?.facts ?? {}
  const detail = ['to', 'cc', 'subject', 'body', 'note', 'when', 'date', 'trade', 'reason']
    .map(k => (str(facts[k]) ? `${k}: ${clip(str(facts[k]), 1200)}` : ''))
    .filter(Boolean)
  return [`- ${a.situation_text ?? a.kind ?? 'Something done'}`, ...detail.map(d => `    ${d}`), a.instruction ? `    The owner said: "${clip(a.instruction, 800)}"` : ''].filter(Boolean).join('\n')
}

export function guessLine(s: GuessStep): string {
  const detail = ['to', 'cc', 'subject', 'body', 'note'].map(k => (str(s.args[k]) ? `${k}: ${clip(str(s.args[k]).replace(/<[^>]+>/g, ' '), 1200)}` : '')).filter(Boolean)
  return [`- ${s.summary}`, ...detail.map(d => `    ${d}`)].join('\n')
}

const GRADE_TOOL: Anthropic.Beta.BetaTool = {
  name: 'grade_guess',
  description: 'Grade IRC\'s guess against what the office actually did. Call it once.',
  input_schema: {
    type: 'object',
    properties: {
      grade: {
        type: 'string', enum: ['right', 'close', 'wrong'],
        description: 'right: the same things done, to the same people, worded so the owner would have sent it as it was. close: the right things to the right people, with small changes to wording, dates or details. wrong: different actions, the wrong person, something important missed or added, or nothing when something was needed.',
      },
      reason: { type: 'string', description: 'One plain sentence: what IRC got right or wrong, for IRC to learn from: "Right trade and date, but the owner also told the homeowner".' },
    },
    required: ['grade', 'reason'],
  },
}

const GRADE_SYSTEM = 'You check the work of IRC, the assistant of an insurance repair builder in Perth. Before the owner dealt with a job, IRC privately wrote down what it would have done. Compare that with what the office actually did and grade it fairly: the actions, who they went to, and the wording. Small wording differences that say the same thing are close, not wrong. Things the office did that are routine bookkeeping (filing, notes) matter less than what went out to people.'

/** The grader's answer, or null if it gave none */
export function readGrade(content: unknown[]): { grade: Grade; reason: string } | null {
  for (const b of content as { type: string; name?: string; input?: Record<string, unknown> }[]) {
    if (b.type !== 'tool_use' || b.name !== GRADE_TOOL.name || !b.input) continue
    const grade = str(b.input.grade)
    if (grade === 'right' || grade === 'close' || grade === 'wrong') return { grade, reason: clip(str(b.input.reason), 400) }
  }
  return null
}

const OUTCOME: Record<Grade, LearningOutcome> = { right: 'accepted', close: 'edited', wrong: 'skipped' }

/** Grades one guess and records it as a learning case. Returns the grade, or null when there was nothing to grade it against */
export async function gradeGuess(db: SupabaseClient, g: GuessRow, opts: { client?: Pick<Anthropic, 'beta'>; at?: Date } = {}): Promise<Grade | null> {
  const at = opts.at ?? new Date()
  // What the office did on the job from just before the guess was taken (the action that froze it) until now
  const from = new Date(Date.parse(g.taken_at) - 2 * 60_000).toISOString()
  const { data } = await db.from('learning_events').select('kind, situation_text, final, instruction, created_at')
    .eq('tenant_id', g.tenant_id).eq('feature', 'office_action').eq('source_id', g.job_id).gte('created_at', from)
    .order('created_at', { ascending: true }).limit(MAX_ACTIONS)
  const actions = (data as ActionRow[] | null) ?? []
  // What was done from the job's card itself (confirmed in the app or by voice, or redone at the owner's word first)
  if (g.card_id) {
    const { data: decided } = await db.from('learning_events').select('kind, situation_text, final, instruction, created_at, outcome')
      .eq('tenant_id', g.tenant_id).eq('feature', 'action_card').eq('source_id', g.card_id).gte('created_at', from)
      .order('created_at', { ascending: true }).limit(5)
    for (const e of (decided as (ActionRow & { final: unknown; outcome: string })[] | null) ?? []) {
      const ran = Array.isArray(e.final) ? e.final as GuessStep[] : []
      for (const s of ran) actions.push({ kind: s.tool, situation_text: `From the card: ${s.summary}`, final: { event: s.tool, facts: s.args }, instruction: null, created_at: e.created_at })
      // Clearing it as dealt with another way says nothing: what was done is in the office's actions
      const elsewhere = (e.instruction ?? '').startsWith('Cleared — the office dealt with it another way')
      if (e.instruction && !e.instruction.startsWith('Cleared —')) actions.push({ kind: 'told', situation_text: 'The owner told IRC on the card', final: null, instruction: e.instruction, created_at: e.created_at })
      if (!ran.length && e.outcome === 'skipped' && !elsewhere) actions.push({ kind: 'cleared', situation_text: `The owner cleared the card: ${e.instruction ? e.instruction.replace(/^Cleared — /, '') : 'nothing more to do'}`, final: null, instruction: null, created_at: e.created_at })
    }
  }
  if (!actions.length) {
    await db.from('card_guesses').update({ graded_at: at.toISOString(), grade_reason: 'Nothing the office did was recorded to grade against' }).eq('id', g.id)
    return null
  }
  const content = [
    `THE SITUATION: ${g.situation_line ?? g.title ?? 'a job needing something'}`,
    `WHAT IRC WOULD HAVE DONE\n${g.steps.length ? g.steps.map(guessLine).join('\n') : '- Nothing to send: it left the job for the owner'}`,
    `WHAT THE OFFICE DID\n${actions.map(actionLine).join('\n')}`,
  ].join('\n\n')
  const client = opts.client ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  const response = await trackAi({ feature: GRADE_FEATURE, provider: 'anthropic', model: GRADE_MODEL, tenantId: g.tenant_id, jobId: g.job_id }, () => client.beta.messages.create({
    model: GRADE_MODEL,
    max_tokens: 400,
    system: GRADE_SYSTEM,
    tools: [GRADE_TOOL],
    tool_choice: { type: 'tool', name: GRADE_TOOL.name },
    messages: [{ role: 'user', content }],
  } as Anthropic.Beta.MessageCreateParamsNonStreaming))
  const out = readGrade(response.content as unknown[])
  if (!out) {
    await logError(GRADE_FEATURE, new Error('The grader gave no grade'), { tenantId: g.tenant_id, jobId: g.job_id })
    return null
  }
  await db.from('card_guesses').update({ grade: out.grade, grade_reason: out.reason, graded_at: at.toISOString() }).eq('id', g.id)
  const said = [...new Set(actions.map(a => a.instruction).filter((s): s is string => !!s))].join(' / ')
  await recordLearning(db, {
    tenantId: g.tenant_id, feature: GUESS_FEATURE, sourceTable: 'card_guesses', sourceId: g.id,
    situation: { ...(g.situation ?? {}), type: g.situation_type },
    situationText: g.situation_line ?? g.title ?? undefined,
    proposed: g.steps.map(s => ({ tool: s.tool, summary: s.summary })),
    final: actions.map(a => ({ event: a.final?.event ?? a.kind, summary: a.situation_text })),
    changes: [`IRC's guess was ${out.grade}: ${out.reason}`, ...actions.map(a => `Done: ${a.situation_text ?? a.kind}`)].slice(0, 12),
    outcome: OUTCOME[out.grade], kind: g.situation_type, instruction: said || undefined,
  })
  return out.grade
}

/** The minute cron: grades the guesses on jobs that have gone quiet. Returns how many were graded. Never throws */
export async function gradeQuietGuesses(db: SupabaseClient, opts: { client?: Pick<Anthropic, 'beta'>; at?: Date } = {}): Promise<number> {
  const at = opts.at ?? new Date()
  if (!opts.client && !process.env.ANTHROPIC_API_KEY) return 0
  let n = 0
  try {
    const { data } = await db.from('card_guesses')
      .select('id, tenant_id, job_id, card_id, situation_type, situation_line, title, situation, steps, seen, taken_at, last_action_at')
      .is('graded_at', null).lt('last_action_at', new Date(at.getTime() - QUIET_MS).toISOString())
      .order('last_action_at', { ascending: true }).limit(PER_RUN)
    for (const g of (data as GuessRow[] | null) ?? []) {
      try {
        if (await gradeGuess(db, g, opts)) {
          n++
          // A new grade may earn the type an offer to start trying (lib/learning/promote.ts)
          const { reviewStages } = await import('./promote')
          await reviewStages(db, g.tenant_id, at)
        }
      } catch (err) {
        await logError(GRADE_FEATURE, err, { tenantId: g.tenant_id, jobId: g.job_id })
        // Not left to fail every minute
        await db.from('card_guesses').update({ graded_at: at.toISOString(), grade_reason: 'Couldn\'t be graded' }).eq('id', g.id)
      }
    }
  } catch (err) {
    await logError(GRADE_FEATURE, err)
  }
  return n
}

/** A supervised card the office decided on: its grade by what was done with it (sent untouched, changed, or not sent). Never throws */
export async function recordSupervisedGrade(db: SupabaseClient, card: Pick<ActionCard, 'id' | 'tenant_id' | 'job_id' | 'title' | 'situation' | 'steps'>, outcome: LearningOutcome, at = new Date()): Promise<Grade | null> {
  const type = card.situation?.type
  if (!isSituationType(type) || !card.job_id) return null
  const grade: Grade | null = outcome === 'accepted' ? 'right' : outcome === 'edited' ? 'close' : outcome === 'skipped' || outcome === 'instructed' ? 'wrong' : null
  if (!grade) return null
  try {
    const stage = await stageOf(db, card.tenant_id, type)
    if (stage === 'watch') return null
    const { data: job } = await db.from('jobs').select('insurer').eq('id', card.job_id).maybeSingle()
    if ((job as { insurer: string | null } | null)?.insurer === FIELD_APP_INSURER) return null
    await db.from('card_guesses').insert({
      tenant_id: card.tenant_id, job_id: card.job_id, card_id: card.id, situation_type: type as SituationType, stage,
      situation_line: card.situation?.line ?? null, title: card.title, situation: card.situation ?? {},
      steps: guessSteps(card.steps), taken_at: at.toISOString(), last_action_at: at.toISOString(),
      grade, grade_reason: { right: 'Sent as IRC prepared it', close: 'Changed before it went', wrong: 'Not sent as prepared' }[grade],
      graded_at: at.toISOString(),
    })
    const { dropAlone, reviewStages } = await import('./promote')
    // A spot-checked card of a type running alone that the owner changed or didn't send: back to them checking
    if (stage === 'alone' && grade !== 'right' && await dropAlone(db, card.tenant_id, type, '', `The owner ${grade === 'close' ? 'changed' : 'didn\'t send'} a spot-checked "${card.title}"`)) {
      const { notifyPhoneUsers } = await import('@/lib/phone/push')
      await notifyPhoneUsers(db as never, card.tenant_id, 'actions.review', { title: 'IRC is back to you checking', body: `You ${grade === 'close' ? 'changed' : 'didn\'t send'} "${card.title}", so IRC will prepare these for you to check again.`, url: '/m/actions', tag: `stage-${type}` })
    }
    await reviewStages(db, card.tenant_id, at)
    return grade
  } catch (err) {
    await logError('card-guess', err, { tenantId: card.tenant_id, jobId: card.job_id })
    return null
  }
}

/** How the owner handled situations like this themselves, with IRC's graded guess: for the planner's prompt. '' when none */
export function formatGuessCases(cases: { situation_text: string | null; changes: string[]; instruction: string | null; created_at: string }[]): string {
  if (!cases.length) return ''
  const day = (iso: string) => new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Perth', day: 'numeric', month: 'short' }).format(new Date(iso))
  const lines = cases.map((c, i) => [
    `${i + 1}. ${day(c.created_at)} — ${c.situation_text ?? 'A past situation'}`,
    ...(c.changes ?? []).map(l => `   - ${l}`),
    ...(c.instruction ? [`   The owner said: "${c.instruction}"`] : []),
  ].join('\n'))
  return `HOW THE OWNER HANDLED SIMILAR SITUATIONS THEMSELVES (IRC had privately guessed first; most alike first)
What the owner did is the right answer. Where IRC's guess was close or wrong, the reason says what to do differently. Follow these where this situation is alike in the ways that matter.

${lines.join('\n\n')}`
}

/**
 * The owner asked to see what IRC would do on a watched job card: it shows its
 * steps from now on, and the guess is marked as seen (a guess the owner saw
 * before acting is still graded, but it's known to have been seen). Returns
 * whether the card was one. Never throws.
 */
export async function revealGuess(db: SupabaseClient, tenantId: string, cardId: string): Promise<boolean> {
  try {
    const { data } = await db.from('action_queue').select('id, job_id, situation, source').eq('tenant_id', tenantId).eq('id', cardId).maybeSingle()
    const card = data as Pick<ActionCard, 'id' | 'job_id' | 'situation' | 'source'> | null
    if (!card || card.source !== 'plan') return false
    await db.from('action_queue').update({ situation: { ...(card.situation ?? {}), guess_seen: 'yes' } }).eq('id', card.id)
    if (card.job_id) await db.from('card_guesses').update({ seen: true }).eq('tenant_id', tenantId).eq('job_id', card.job_id).is('graded_at', null)
    return true
  } catch (err) {
    await logError('card-guess', err, { tenantId })
    return false
  }
}
