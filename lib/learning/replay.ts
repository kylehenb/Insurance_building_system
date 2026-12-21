import Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import { offSchema } from '@/lib/ai/response-text'
import { trackAi } from '@/lib/health/ai-usage'
import { DECISION_OUTCOMES, type LearningEvent } from './events'

// The replay check (tech spec §24.5, "Tested before it's used"): before the
// nightly review adds a lesson or rewrites one, the lesson is tested against
// the office's own recent decisions for that feature — every correction,
// skip and instruction, and the proposals confirmed untouched. A model reads
// each past case where the lesson would apply and says whether following it
// would have gone against what the office actually did. One conflict and
// the lesson is held back: it isn't used, and the review's record says which
// case it failed on and why. Lessons the office taught in its own words are
// never held back — the office's word is the test.

export const REPLAY_MODEL = process.env.LEARNING_REPLAY_MODEL || 'claude-sonnet-5-6'

/** How many of the feature's recent decisions a lesson is tested against */
export const REPLAY_CASES = 60
const LOOK_BACK_DAYS = 90

/** What the office did: decisions, instructions and misses (not runs IRC did by itself, nor plain observations) */
const TESTED_OUTCOMES = [...DECISION_OUTCOMES, 'instructed', 'missed']

export type Candidate = { applies_when: string; lesson: string }
export type Conflict = { case_id: string; situation: string; why: string }
export type ReplayVerdict = { candidate: Candidate; conflicts: Conflict[] }
export type ReplayFn = (db: SupabaseClient, opts: { tenantId: string; feature: string; candidates: Candidate[]; client?: Pick<Anthropic, 'beta'>; now?: Date }) => Promise<ReplayVerdict[]>

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['lesson', 'conflicts'],
        properties: {
          lesson: { type: 'string' },
          conflicts: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['case', 'why'], properties: { case: { type: 'string' }, why: { type: 'string' } } } },
        },
      },
    },
  },
}

export const REPLAY_SYSTEM_PROMPT = `You test proposed lessons for an AI feature in IRC Master (Insurance Repair Co, building insurance repairs in Perth) against what the office really did, before any lesson is used.

You get proposed lessons (C1, C2…: when each applies, and what it says to do) and the office's recent decisions on the feature (R1, R2…): the situation, what the AI proposed and what the office did with it. "accepted" means the proposal was exactly right. "edited" lists what the office changed — the changed version is what it wanted. "skipped" means nothing should have been done. "instructed" gives the office's own words. "missed" is something the office did that the AI didn't propose.

For each proposed lesson, go through the decisions where its "when" truly matches the situation. A conflict is a decision where following the lesson would have produced something different from what the office did: an untouched proposal the lesson would have changed, an edit the lesson would have undone or gone against, a skip the lesson would have acted on, an instruction it contradicts. A decision the lesson doesn't apply to is not a conflict. A decision the lesson agrees with is not a conflict. When unsure whether it applies, it isn't a conflict.

Answer with every proposed lesson by its reference, and for each its conflicts: the decision's reference and one short sentence on what the office did that the lesson goes against. No conflicts: an empty list.`

const day = (iso: string) => iso.slice(0, 10)

function caseLine(ref: string, e: LearningEvent): string {
  return [
    `${ref} (${day(e.created_at)}, ${e.outcome}) ${e.situation_text ?? JSON.stringify(e.situation)}`,
    ...(e.changes ?? []).slice(0, 8).map(c => `   - ${c}`),
    ...(e.instruction ? [`   Instruction: "${e.instruction}"`] : []),
  ].join('\n')
}

/** The model's answer, read defensively: anything malformed is dropped */
export function parseReplay(text: string): { lesson: string; conflicts: { case: string; why: string }[] }[] {
  try {
    const raw = JSON.parse(text) as { results?: unknown }
    if (!Array.isArray(raw.results)) return []
    return raw.results.flatMap(r => {
      const o = r as { lesson?: unknown; conflicts?: unknown }
      if (typeof o?.lesson !== 'string') return []
      const conflicts = Array.isArray(o.conflicts)
        ? o.conflicts.flatMap(c => {
          const x = c as { case?: unknown; why?: unknown }
          return typeof x?.case === 'string' ? [{ case: x.case.trim(), why: typeof x.why === 'string' ? x.why.trim() : '' }] : []
        })
        : []
      return [{ lesson: o.lesson.trim(), conflicts }]
    })
  } catch {
    return []
  }
}

/**
 * Tests proposed lessons against the feature's recent decisions. Returns a
 * verdict for every candidate; with no past decisions to test against,
 * none conflict. Throws when the model can't be asked or its answer can't
 * be read — the caller then holds everything back and tries again.
 */
export const replayCheck: ReplayFn = async (db, { tenantId, feature, candidates, client, now = new Date() }) => {
  if (!candidates.length) return []
  const since = new Date(now.getTime() - LOOK_BACK_DAYS * 86_400_000).toISOString()
  const { data, error } = await db.from('learning_events')
    .select('id, situation, situation_text, changes, outcome, instruction, created_at')
    .eq('tenant_id', tenantId).eq('feature', feature).in('outcome', TESTED_OUTCOMES).gte('created_at', since)
    .order('created_at', { ascending: false }).limit(REPLAY_CASES)
  if (error) throw new Error(error.message)
  const past = ((data ?? []) as LearningEvent[]).reverse()
  if (!past.length) return candidates.map(candidate => ({ candidate, conflicts: [] }))

  const caseRef = new Map(past.map((e, i) => [`R${i + 1}`, e]))
  const prompt = [
    `Feature: ${feature}`,
    `PROPOSED LESSONS\n${candidates.map((c, i) => `C${i + 1} When: ${c.applies_when}\n   ${c.lesson.replace(/\n/g, '\n   ')}`).join('\n')}`,
    `THE OFFICE'S RECENT DECISIONS (oldest first)\n${[...caseRef].map(([r, e]) => caseLine(r, e)).join('\n')}`,
  ].join('\n\n')

  const ai = client ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  const fallback = REPLAY_MODEL.startsWith('claude-haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }
  const response = await trackAi({ feature: 'learning-replay', provider: 'anthropic', model: REPLAY_MODEL, tenantId }, () => ai.beta.messages.create({
    model: REPLAY_MODEL,
    max_tokens: 8000,
    system: REPLAY_SYSTEM_PROMPT,
    output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: prompt }],
    ...fallback,
  } as Anthropic.Beta.MessageCreateParamsNonStreaming))
  if (response.stop_reason === 'refusal') throw new Error('The replay check declined')
  if (response.stop_reason === 'max_tokens') throw new Error('The replay check was cut short')
  if (offSchema(response)) throw new Error('The replay check came back in an unexpected form')
  const text = response.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('')
  const answers = parseReplay(text)
  if (!answers.length) throw new Error('The replay check gave no answer')

  return candidates.map((candidate, i) => {
    const found = answers.find(a => a.lesson === `C${i + 1}`)
    // Not answered for: not tested, so not used
    if (!found) return { candidate, conflicts: [{ case_id: '', situation: '', why: 'The replay check gave no answer for it' }] }
    const conflicts = (found?.conflicts ?? []).flatMap(c => {
      const e = caseRef.get(c.case)
      return e ? [{ case_id: e.id, situation: e.situation_text ?? '', why: c.why }] : []
    })
    return { candidate, conflicts }
  })
}
