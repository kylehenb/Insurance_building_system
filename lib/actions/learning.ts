import type { SupabaseClient } from '@supabase/supabase-js'
import { activeLessons, formatLessons } from '@/lib/learning/lessons'
import { manualLearning } from '@/lib/manual/read'
import { formatCases, recordLearning, similarCases, type Likeness, type LearningOutcome, type Situation } from '@/lib/learning/events'
import { decodeEntities } from '@/lib/mail/summary'
import { AUDIENCE_TOOLS, audienceOf, stepKind } from '@/lib/learning/autonomy'
import { THEN_TOOL, type ActionCard, type CardStep } from './cards'

// Action cards on the learning module (tech spec §24): the situation a card
// is made in, what the office did with the AI's proposal (recorded when the
// card is confirmed, skipped or sent back with instructions), and the past
// cases and lessons the AI reads when it makes the next one.

export const FEATURE = 'action_card'

/** Free mail: the domain says nothing about who's writing */
const FREE_MAIL = /^(gmail|googlemail|hotmail|outlook|live|yahoo|icloud|me|bigpond|iinet|optusnet|westnet|aol|protonmail)\./i

/** Which facts make two cards alike, and how much */
export const CARD_LIKENESS: Likeness = {
  weights: { type: 3, sender_email: 4, subject: 3, sender_domain: 2, insurer: 2, stage: 1.5, kind: 1, job_type: 1, loss_type: 0.5, on_job: 0.5 },
  text: ['subject'],
  minScore: 3,
}

type JobFacts = { insurer: string | null; job_type: string | null; current_stage: string | null; loss_type: string | null; phase: string | null }

async function jobFacts(db: SupabaseClient, tenantId: string, jobId: string | null): Promise<JobFacts | null> {
  if (!jobId) return null
  const { data } = await db.from('jobs').select('insurer, job_type, current_stage, loss_type, phase').eq('tenant_id', tenantId).eq('id', jobId).maybeSingle()
  return (data as JobFacts | null) ?? null
}

/** The situation of a card: who wrote (or who it's to chase), about what, and the job's insurer and stage */
export async function cardSituation(
  db: SupabaseClient,
  tenantId: string,
  about: { kind: 'email' | 'followup' | 'appointment' | 'plan'; sender?: { name: string; email: string } | null; subject: string; jobId: string | null; who?: string | null },
): Promise<Situation> {
  const job = await jobFacts(db, tenantId, about.jobId).catch(() => null)
  const email = about.sender?.email.trim().toLowerCase() || null
  const domain = email?.split('@')[1] ?? null
  return {
    kind: about.kind,
    sender_email: email,
    sender_name: about.sender?.name?.trim() || about.who?.trim() || null,
    sender_domain: domain && !FREE_MAIL.test(domain) ? domain : null,
    subject: about.subject.trim() || null,
    on_job: about.jobId ? 'yes' : 'no',
    insurer: job?.insurer ?? null,
    job_type: job?.job_type ?? null,
    stage: job?.current_stage ?? null,
    loss_type: job?.loss_type ?? null,
    // The job's phase picks the office manual's stage page (not a likeness fact)
    phase: job?.phase ?? null,
  }
}

/** One line saying what the card was about */
export function situationText(s: Situation): string {
  const who = s.sender_name && s.sender_email ? `${s.sender_name} <${s.sender_email}>` : s.sender_email ?? s.sender_name
  const head = s.kind === 'followup' ? `Follow-up the office set${who ? ` (with ${who})` : ''}`
    : s.kind === 'appointment' ? 'Check-in after a job appointment'
    : s.kind === 'plan' ? `A step in the job's plan${who ? ` (about ${who})` : ''}`
    : `Email${who ? ` from ${who}` : ''}`
  const job = s.on_job === 'yes'
    ? [s.insurer, s.job_type, s.loss_type, s.stage && `stage: ${s.stage}`].filter(Boolean).join(', ') || 'on a job'
    : 'not on a job'
  return `${head}${s.subject ? ` — "${s.subject}"` : ''} — ${job}`
}

/**
 * What the AI reads before proposing: the office manual's pages for this
 * card's stage, insurer and people (and what's been taught since they were
 * written), then the most alike past cards. A company with no manual yet
 * reads the lessons instead. '' when there's nothing yet.
 */
export async function cardLearning(db: SupabaseClient, tenantId: string, situation: Situation, cardId: string, opts: { withNext?: boolean } = {}): Promise<string> {
  // Cards made before the phase was kept have none: no stage page rather than the wrong one
  const phase = 'phase' in situation ? situation.phase : situation.on_job === 'no' ? null : undefined
  const [manual, cases, guesses] = await Promise.all([
    manualLearning(db, tenantId, {
      phase: situation.on_job === 'no' ? null : phase, insurer: situation.insurer, withNext: opts.withNext,
      people: [situation.sender_name, situation.sender_email, situation.sender_domain],
    }),
    similarCases(db, { tenantId, feature: FEATURE, situation, likeness: CARD_LIKENESS, excludeSourceId: cardId }),
    // How the owner handled situations like it themselves, with IRC's graded private guess (lib/learning/guesses.ts)
    similarCases(db, { tenantId, feature: 'card_guess', situation, likeness: CARD_LIKENESS, limit: 3 }),
  ])
  const guidance = manual ?? formatLessons(await activeLessons(db, tenantId, FEATURE))
  const { formatGuessCases } = await import('@/lib/learning/guesses')
  return [guidance, formatCases(cases), formatGuessCases(guesses)].filter(Boolean).join('\n\n')
}

// ── What changed ──

/** A step as it's remembered: what it does, and its text for an email */
type StepRecord = { tool: string; summary: string; args: Record<string, unknown> }

const MAX_TEXT = 700
const clip = (s: string, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** An edited email's text from its draft: tags out, line breaks kept */
export function htmlText(html: string): string {
  return decodeEntities(html
    .replace(/<(style|script)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** The step as it went: an email edited in the composer goes as its draft */
function asDone(step: CardStep): StepRecord {
  if (step.tool !== 'send_email' || !step.draft) return { tool: step.tool, summary: step.summary, args: step.args }
  const d = step.draft
  return { tool: step.tool, summary: step.summary, args: { ...step.args, to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, body: htmlText(d.html) } }
}

const asProposed = (step: CardStep): StepRecord => ({ tool: step.tool, summary: step.summary, args: step.args })

const show = (v: unknown) => {
  if (v === undefined || v === null || v === '') return '(nothing)'
  return clip(typeof v === 'string' ? v : JSON.stringify(v), 200)
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** Plain lines for what the office changed on one step */
function stepChanges(proposed: StepRecord, done: StepRecord): string[] {
  const out: string[] = []
  const keys = new Set([...Object.keys(proposed.args), ...Object.keys(done.args)])
  for (const key of keys) {
    const before = proposed.args[key]
    const after = done.args[key]
    if (same(before, after) || ((before ?? '') === '' && (after ?? '') === '')) continue
    if (key === 'body' || key === 'note') {
      out.push(`${proposed.summary}: the office rewrote the ${key === 'body' ? 'email' : 'note'}. What went: "${clip(String(after ?? ''))}"`)
    } else {
      out.push(`${proposed.summary}: ${key.replace(/_/g, ' ')} changed from ${show(before)} to ${show(after)}`)
    }
  }
  return out
}

/** Steps that ran (or are waiting for approval) */
const ran = (s: CardStep) => s.status === 'done' || s.status === 'waiting'

/**
 * Compares the AI's proposal with what was done: one line per change, and
 * the outcome. A step that ran unchanged needs no line.
 */
export function compareCard(aiSteps: CardStep[], steps: CardStep[], ended: 'confirmed' | 'skipped'): { changes: string[]; outcome: LearningOutcome } {
  const changes: string[] = []
  const now = new Map(steps.map(s => [s.id, s]))
  const proposedIds = new Set(aiSteps.map(s => s.id))
  for (const p of aiSteps) {
    const s = now.get(p.id)
    if (!s || !ran(s)) {
      changes.push(`Dropped: ${p.summary}`)
      continue
    }
    changes.push(...stepChanges(asProposed(p), asDone(s)))
  }
  for (const s of steps) {
    if (proposedIds.has(s.id) || !ran(s)) continue
    const done = asDone(s)
    const text = typeof done.args.body === 'string' ? done.args.body : typeof done.args.note === 'string' ? done.args.note : ''
    changes.push(`Added: ${s.summary}${text ? `. What went: "${clip(text)}"` : ''}`)
  }
  const anyRan = steps.some(ran)
  const outcome: LearningOutcome = ended === 'skipped' && !anyRan ? 'skipped' : changes.length ? 'edited' : 'accepted'
  return { changes, outcome }
}

/** The steps that went, as they went */
const records = (steps: CardStep[]) => steps.map(s => ({ ...asDone(s), status: s.status ?? null }))

/**
 * Records what the office did with a card's proposal — when it's done
 * (all its steps run or skipped) or skipped. Cards made before the learning
 * module (no ai_steps) aren't recorded. Never throws.
 */
/** Why a card was cleared (Clear on the card, status 'skipped'), when the office says (§24.7): done another way isn't the AI being wrong */
export type SkipReason = 'done_elsewhere' | 'not_needed' | 'wrong'
export const SKIP_REASONS: Record<SkipReason, string> = {
  done_elsewhere: 'Cleared — the office dealt with it another way; the proposal wasn\'t wrong',
  not_needed: 'Cleared — it didn\'t need doing on this job',
  wrong: 'Cleared — the AI got it wrong',
}
export const isSkipReason = (v: unknown): v is SkipReason => typeof v === 'string' && v in SKIP_REASONS

export async function recordCardDecision(db: SupabaseClient, card: ActionCard, userId: string | null, ended: 'confirmed' | 'skipped', reason?: SkipReason, opts: { steps?: boolean } = {}): Promise<void> {
  if (!card.ai_steps) return
  const { changes, outcome } = compareCard(card.ai_steps, card.steps, ended)
  const situation = card.situation ?? {}
  await recordLearning(db, {
    tenantId: card.tenant_id,
    feature: FEATURE,
    sourceTable: 'action_queue',
    sourceId: card.id,
    situation,
    situationText: situationText(situation),
    proposed: card.ai_steps.map(asProposed),
    final: records(card.steps.filter(ran)),
    changes,
    outcome,
    kind: card.category,
    userId,
    ...(reason ? { instruction: SKIP_REASONS[reason] } : {}),
  })
  // A job card (lib/learning/guesses.ts): watched, its steps as IRC wrote them are its private guess, graded once the job
  // goes quiet; trying (supervised) or doing alone, graded now by what was done with it
  if (situation.type && card.job_id && reason !== 'done_elsewhere') {
    const { recordSupervisedGrade, snapshotGuess } = await import('@/lib/learning/guesses')
    if (!(await recordSupervisedGrade(db, card, outcome))) await snapshotGuess(db, { tenantId: card.tenant_id, jobId: card.job_id, card })
  }
  // "Done another way" says nothing about the steps: their record (and any auto-confirm streak) stays as it was
  // steps: false — each step's record was kept as it was done (done by hand, lib/learning/observed.ts)
  if (reason !== 'done_elsewhere' && opts.steps !== false) await recordStepDecisions(db, card, userId, ended)
}

/** Each step's own record, for auto-confirm by step type (§24.7): statistics only, not reviewed for lessons */
export const STEP_FEATURE = 'action_step'

/**
 * A step's kind for its track record and switch: its tool, and for a
 * general-purpose email who it goes to ("send_email:insurer") — so emails to
 * trades can earn their independence without emails to insurers (§24.7).
 */
export async function cardStepKind(db: SupabaseClient, card: Pick<ActionCard, 'tenant_id' | 'job_id' | 'situation'>, step: CardStep): Promise<string> {
  if (!AUDIENCE_TOOLS.has(step.tool)) return step.tool
  const args = step.draft ? { to: step.draft.to, cc: step.draft.cc } : step.args
  const about = card.situation?.sender_email
  return stepKind(step.tool, await audienceOf(db, card.tenant_id, card.job_id, args, typeof about === 'string' ? about : null))
}

/**
 * How each step the AI proposed went: run unchanged (accepted), changed
 * (edited) or not run (skipped). Readiness for a step type is counted from these.
 */
export function stepOutcomes(card: Pick<ActionCard, 'ai_steps' | 'steps'>, ended: 'confirmed' | 'skipped'): { step: CardStep; outcome: LearningOutcome }[] {
  const now = new Map(card.steps.map(s => [s.id, s]))
  // A "Then:" step does nothing itself — what it asks for is judged on the card that prepares it
  return (card.ai_steps ?? []).filter(p => p.tool !== THEN_TOOL).map(p => {
    const s = now.get(p.id)
    const outcome: LearningOutcome = ended === 'skipped' || !s || !ran(s) ? 'skipped' : stepChanges(asProposed(p), asDone(s)).length ? 'edited' : 'accepted'
    return { step: p, outcome }
  })
}

async function recordStepDecisions(db: SupabaseClient, card: ActionCard, userId: string | null, ended: 'confirmed' | 'skipped'): Promise<void> {
  for (const { step: p, outcome } of stepOutcomes(card, ended)) {
    await recordLearning(db, {
      tenantId: card.tenant_id, feature: STEP_FEATURE, sourceTable: 'action_queue', sourceId: card.id,
      situation: card.situation ?? {}, situationText: p.summary, outcome, kind: await cardStepKind(db, card, p), userId,
    })
  }
}

/** Records the office sending a card (or one step) back with instructions. Never throws */
export async function recordCardInstruction(
  db: SupabaseClient, card: ActionCard, userId: string | null, instruction: string, stepId?: string,
): Promise<void> {
  if (!instruction.trim()) return
  const situation = card.situation ?? {}
  const step = stepId ? card.steps.find(s => s.id === stepId) : undefined
  await recordLearning(db, {
    tenantId: card.tenant_id,
    feature: FEATURE,
    sourceTable: 'action_queue',
    sourceId: card.id,
    situation,
    situationText: situationText(situation),
    proposed: card.steps.map(asProposed),
    changes: step
      ? [`Sent back one step: ${step.summary}`]
      : [`Sent back the whole card: ${card.steps.length ? card.steps.map(s => s.summary).join('; ') : '(no steps)'}`],
    outcome: 'instructed',
    instruction,
    kind: card.category,
    userId,
  })
}
