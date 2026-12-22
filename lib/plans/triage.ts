import Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import { trackAi } from '@/lib/health/ai-usage'
import { logError } from '@/lib/health/errors'
import { planText, type JobPlan } from './plan'
import { signalLines } from './planner'

// The first look at what happened on a job (tech spec §26.2), on the cheap
// model: does it change anything, and how much? Most of what lands on a job
// is a thank-you, a remittance or a "will do" — that leaves the job's card as
// it is. One trade wanting a reply is a small change (the cheap model writes
// it); a change that moves other trades, the homeowner or the insurer is a big
// one (the whole job thought through, on AI_PLAN_MODEL).

export const TRIAGE_MODEL = process.env.AI_PLAN_TRIAGE_MODEL || 'claude-haiku-5-5'
export const TRIAGE_FEATURE = 'job-plan-triage'
/**
 * The model thinks before it answers and the thinking counts towards this: at
 * 400 it used the lot up and a third of first looks gave no answer (Dec 2026).
 */
const MAX_TOKENS = 4000
export const SIZES = ['none', 'small', 'big'] as const
export type Size = typeof SIZES[number]
export type Triage = { size: Size; why: string }

type Signal = { at: string; kind: string; text: string }

const SORT: Anthropic.Beta.BetaTool = {
  name: 'sort_change',
  description: 'Say how much what happened changes the job.',
  input_schema: {
    type: 'object',
    properties: {
      size: {
        type: 'string',
        enum: [...SIZES],
        description: 'none: changes nothing for the office (a thank-you, "will do", "received", a remittance, a copy of something already known, or something the job\'s card already handles) — but never when it answers, changes or puts off something the job is waiting on, or asks the office anything. small: one person needs a reply or one thing on the card needs changing, with no knock-on for anyone else. big: it moves a date others depend on, cancels or adds work, brings a complaint, an insurer decision or pressure, or the job is due its planned look and something may have been missed.',
      },
      why: { type: 'string', description: 'One short line.' },
    },
    required: ['size', 'why'],
  },
}

const SYSTEM = 'You sort what has just happened on an insurance repair job for Insurance Repair Co (Perth) before anyone spends time on it. Be quick: call sort_change once. When unsure between small and big, say big; between none and small, say small.'

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

type Comm = { type: string | null; direction: string | null; contact_name: string | null; subject: string | null; body_text: string | null; content: string | null; created_at: string }

export function readTriage(content: Anthropic.Beta.BetaContentBlock[]): Triage | null {
  const use = content.find(b => b.type === 'tool_use' && b.name === SORT.name) as { input?: unknown } | undefined
  const x = use?.input && typeof use.input === 'object' ? use.input as Record<string, unknown> : null
  const size = typeof x?.size === 'string' ? x.size.trim().toLowerCase() : ''
  if (!(SIZES as readonly string[]).includes(size)) return null
  return { size: size as Size, why: typeof x?.why === 'string' ? clip(x.why.trim(), 200) : '' }
}

/**
 * How much what happened changes the job. A job with no plan yet, or a first
 * look that fails or can't be read, gets the full look (big) — never dropped.
 */
export async function triageJob(db: SupabaseClient, p: {
  tenantId: string
  jobId: string
  jobNumber: string
  plan: JobPlan | null
  signals: Signal[]
  client?: Pick<Anthropic, 'beta'>
}): Promise<Triage> {
  if (!p.plan) return { size: 'big', why: 'its first plan' }
  // A job that has sat on one of the office's steps (lib/plans/stalled.ts): always the full look
  const stalled = p.signals.find(s => s.kind === 'stalled')
  if (stalled) return { size: 'big', why: stalled.text }
  // Planned before every job had a next move (moves.ts): settle whose it is
  if (!p.plan.turn) return { size: 'big', why: 'whose move it is isn\'t settled yet' }
  // Something waited on is due: never "nothing changed"
  const due = p.signals.some(s => s.kind === 'due' || s.kind === 'overdue')
  try {
    const [{ data: comms }, { data: cards }] = await Promise.all([
      db.from('communications').select('type, direction, contact_name, subject, body_text, content, created_at')
        .eq('tenant_id', p.tenantId).eq('job_id', p.jobId).gte('created_at', p.plan.made_at)
        .order('created_at', { ascending: false }).limit(5),
      db.from('action_queue').select('title, description, steps')
        .eq('tenant_id', p.tenantId).eq('job_id', p.jobId).eq('source', 'plan').in('status', ['pending', 'failed']).limit(1),
    ])
    const card = ((cards as { title: string; description: string | null; steps: { summary: string }[] }[] | null) ?? [])[0]
    const lines = ((comms as Comm[] | null) ?? []).map(c =>
      `- ${c.type === 'email' ? (c.direction === 'outbound' ? 'Email sent' : 'Email in') : c.type ?? 'Note'}${c.contact_name ? ` from ${c.contact_name}` : ''}${c.subject ? ` — ${c.subject}` : ''}:\n  ${clip((c.body_text || c.content || '').replace(/\s+/g, ' ').trim(), 1200)}`)
    const content = [
      `JOB ${p.jobNumber}`,
      `THE PLAN\n${planText(p.plan)}`,
      `THE JOB'S CARD NOW\n${card ? `${card.title}${card.description ? ` — ${clip(card.description, 400)}` : ''}\nSteps: ${card.steps.map(s => s.summary).join('; ') || 'none'}` : '(none)'}`,
      `WHAT HAPPENED\n${signalLines(p.signals)}`,
      lines.length ? `THE EMAILS AND NOTES\n${lines.join('\n')}` : '',
    ].filter(Boolean).join('\n\n')
    const client = p.client ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    const ask = (toolChoice: Anthropic.Beta.BetaToolChoice) => trackAi({ feature: TRIAGE_FEATURE, provider: 'anthropic', model: TRIAGE_MODEL, tenantId: p.tenantId, jobId: p.jobId }, () => client.beta.messages.create({
      model: TRIAGE_MODEL,
      max_tokens: MAX_TOKENS,
      system: SYSTEM,
      tools: [SORT],
      tool_choice: toolChoice,
      messages: [{ role: 'user', content }],
    } as Anthropic.Beta.MessageCreateParamsNonStreaming))
    // Free to think first; if that ends with no answer, asked once more for the answer alone
    const out = readTriage((await ask({ type: 'auto' })).content)
      ?? readTriage((await ask({ type: 'tool', name: SORT.name })).content)
    if (out) return due && out.size === 'none' ? { ...out, size: 'small' } : out
    await logError('job-plan-triage', new Error('The first look gave no answer'), { tenantId: p.tenantId, detail: { jobId: p.jobId } })
  } catch (err) {
    await logError('job-plan-triage', err, { tenantId: p.tenantId, detail: { jobId: p.jobId } })
  }
  return { size: 'big', why: 'the first look didn\'t answer' }
}
