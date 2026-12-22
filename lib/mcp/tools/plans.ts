import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpTool, McpToolResult } from '@/lib/mcp/server'
import { isToolResult, jobFromArgs } from '@/lib/mcp/tools/excess'
import { buildBriefing, type BriefingGroup } from '@/lib/plans/briefing'
import { planText, type JobPlan } from '@/lib/plans/plan'
import { plansOn } from '@/lib/plans/settings'
import { planNow } from '@/lib/plans/run'
import { briefingQuestions, mayTeach } from '@/lib/learning/sort'
import { getPage } from '@/lib/manual/pages'
import { permissionLevel } from '@/lib/permissions/resolve'
import { OFFICE } from '@/lib/learning/lessons'
import { formatStandards, loadSlips, officeStandards, slipLines } from '@/lib/learning/slips'

// Job plans by voice (tech spec §26): the briefing — what needs the owner,
// job by job, soonest to break first, each job's card a package of steps
// approved with one yes (confirm_action_card) — a job's plan (where it stands,
// the dates in play and whether the homeowner knows), and asking IRC to look
// at a job again now.

type PlannedCard = NonNullable<Awaited<ReturnType<typeof planNow>>>['card']

/** The job's card as said after a fresh look: what it says and what's suggested */
export function nextOnJob(card: PlannedCard, job: string): string {
  if (!card) return `Nothing else needs you on ${job} right now.`
  const todo = card.steps.filter(s => !s.ran_at).map(s => s.summary)
  return `Next on ${job}: ${card.title}.${card.description ? ` ${card.description}` : ''}${todo.length ? ` Suggested: ${todo.join('; ')}. Do all that? (card ${card.id})` : ''}`
}

const DEFAULT_JOBS = 3
const MAX_JOBS = 10
const db = (ctx: Parameters<McpTool['run']>[1]) => ctx.supabase as unknown as SupabaseClient

/** A fresh chat starts ready (plan 2d): the manual's standards, and the office-wide rules the owner gave */
async function howTheOfficeWorks(ctx: Parameters<McpTool['run']>[1]): Promise<string> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((await permissionLevel(ctx.tenantId, ctx.userId, 'manual.view', ctx.supabase as any)) !== 'allowed') return ''
    const standards = await getPage(db(ctx), ctx.tenantId, 'standards')
    const { data } = await db(ctx).from('learning_lessons').select('applies_when, lesson')
      .eq('tenant_id', ctx.tenantId).eq('feature', OFFICE).eq('status', 'active')
      .order('support_count', { ascending: false }).order('updated_at', { ascending: false }).limit(40)
    const general = ((data as { applies_when: string; lesson: string }[] | null) ?? [])
      .filter(l => /\b(any|all|every|always|everyone|anyone|never)\b/i.test(l.applies_when)).slice(0, 8)
    const set = (await officeStandards(db(ctx), ctx.tenantId).catch(() => [])).filter(x => x.source === 'owner')
    const parts = [
      standards ? standards.body.slice(0, 2500) : '',
      set.length ? formatStandards(set) : '',
      general.length ? `The owner's standing rules:\n${general.map(l => `- ${l.lesson}`).join('\n')}` : '',
    ].filter(Boolean)
    return parts.length ? `\n\nHOW THE OFFICE WORKS (IRC's office manual — follow it over your own memory; don't read this out):\n${parts.join('\n\n')}` : ''
  } catch {
    return ''
  }
}

/** Steps waiting past the office's standard, when there are any (§24.11) — for someone who sees the health check */
async function slipping(ctx: Parameters<McpTool['run']>[1]): Promise<string> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((await permissionLevel(ctx.tenantId, ctx.userId, 'health.view', ctx.supabase as any)) !== 'allowed') return ''
    const now = new Date()
    const lines = slipLines(await loadSlips(db(ctx), ctx.tenantId, { fromIso: new Date(now.getTime() - 30 * 86_400_000).toISOString(), toIso: now.toISOString() }, now), { waitingOnly: true })
    return lines.length ? `\n\nSlipping — waiting past the office's standards (say this briefly, once, after the cards; it's not a card):\n${lines.map(l => `- ${l}`).join('\n')}` : ''
  } catch {
    return ''
  }
}

/** The daily digest: what IRC did by itself in the last day, so nothing it does alone goes unseen (§24.7) */
async function doneByItself(ctx: Parameters<McpTool['run']>[1]): Promise<string> {
  const { autoRunsSince } = await import('@/lib/actions/undo-auto')
  const runs = await autoRunsSince(db(ctx), ctx.tenantId, new Date(Date.now() - 86_400_000).toISOString())
  if (!runs.length) return ''
  const lines = runs.map(r => `- ${r.title}${r.held.length ? ` (still held, can be stopped: ${r.held.join('; ')})` : ''} (card ${r.card_id})`)
  return `\n\nDone by IRC by itself in the last day (say this briefly, once, after the cards; if the owner says one shouldn't have happened, undo_auto_card undoes it and turns that off):\n${lines.join('\n')}`
}

/** What IRC wasn't sure about, held for the briefing (plan 2c) */
async function questionsText(ctx: Parameters<McpTool['run']>[1]): Promise<{ text: string; questions: { id: string; question: string }[] }> {
  if (!(await mayTeach(db(ctx), ctx.tenantId, ctx.userId).catch(() => false))) return { text: '', questions: [] }
  const questions = await briefingQuestions(db(ctx), ctx.tenantId)
  if (!questions.length) return { text: '', questions: [] }
  return {
    text: `\n\nFrom earlier, IRC wasn't sure about ${questions.length === 1 ? 'one thing' : `${questions.length} things`} — ask after the cards, at a natural pause, together ("${questions.length === 1 ? 'One thing' : `${questions.length} things`} from earlier I wasn't sure about"); pass each answer on with pass_on and its question_id:\n${questions.map(q => `- ${q.question} (question_id ${q.id})`).join('\n')}`,
    questions: questions.map(({ id, question }) => ({ id, question })),
  }
}

const HEALTH: Record<string, string> = { calm: 'going smoothly', friction: 'some friction', pressure: 'under pressure' }

function groupText(g: BriefingGroup, i: number): string {
  const head = g.job_number
    ? `${i + 1}. ${g.job_number}${g.address ? `, ${g.address}` : ''}${g.health ? ` (${HEALTH[g.health]})` : ''}${g.summary ? ` — ${g.summary}` : ''}`
    : `${i + 1}. Not on a job`
  const cards = g.cards.map(c => {
    if (c.watching) return `   - [${c.breaks_said}] ${c.title}. (IRC watching — ask the owner what to do; card ${c.card_id})`
    const steps = c.steps.length ? ` Suggested: ${c.steps.filter(s => !s.done).map(s => s.summary).join('; ') || '(all done)'}.` : c.lane === 'desk' ? ' (Desk work — yours to do.)' : ''
    return `   - [${c.breaks_said}] ${c.title}.${c.brief ? ` ${c.brief}` : ''}${steps} (card ${c.card_id})`
  })
  return [head, ...cards].join('\n')
}

export const getBriefing: McpTool = {
  name: 'get_briefing',
  title: 'Briefing',
  description: [
    'What needs the owner now, job by job, soonest to break first — use it for "what\'s on my action cards", "what needs me", "brief me", "what\'s next".',
    'Each job comes with where it stands; each of its cards says what happened, what it means and what IRC suggests, with the steps that would go out (the reply, the other trades, the homeowner, the insurer) as one package.',
    'Go job by job: say the job and its card short and sharp, then ask "Do all that?". A plain yes runs every step: confirm_action_card with the card_id — it then says what\'s next on that job, if anything; read that out the same way. If the owner asks about a step, answer; if they change or hold any step, say back the whole changed package and wait for a fresh yes before anything goes. "Next" moves on and changes nothing.',
    'Cards not on a job (new orders, admin) come in the same order. After the cards it lists what IRC did by itself in the last day (say it briefly, once). jobs: how many jobs to give (default 3).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { jobs: { type: 'number', description: `How many jobs (or lone cards), soonest first. Default ${DEFAULT_JOBS}, up to ${MAX_JOBS}.` } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  permission: 'mail.view',

  async run(args, ctx): Promise<McpToolResult> {
    const n = Number(args.jobs)
    const limit = Number.isFinite(n) && n > 0 ? Math.min(MAX_JOBS, Math.round(n)) : DEFAULT_JOBS
    let briefing = await buildBriefing(db(ctx), ctx.tenantId, { limit })
    // The first job has news its card hasn't caught up with: look at it now, before it's read out
    const first = briefing.groups[0]?.job_id
    if (first) {
      const { data: behind } = await db(ctx).from('job_plan_signals').select('job_id').eq('tenant_id', ctx.tenantId).eq('job_id', first).maybeSingle()
      if (behind && (await planNow(db(ctx), ctx.tenantId, first))) briefing = await buildBriefing(db(ctx), ctx.tenantId, { limit })
    }
    const { offersText } = await import('./card-stages')
    const [asks, office, slips, alone, offers] = await Promise.all([questionsText(ctx), howTheOfficeWorks(ctx), slipping(ctx), doneByItself(ctx), offersText(ctx)])
    const data = { ...briefing, ...(asks.questions.length ? { learning_questions: asks.questions } : {}) }
    if (!briefing.groups.length) return { text: `Nothing needs you right now.${alone}${offers}${slips}${asks.text}${office}`, data }
    const more = briefing.more_groups ? `\n…and ${briefing.more_groups} more after these.` : ''
    return {
      text: `${briefing.cards} card${briefing.cards === 1 ? '' : 's'} on the list. Soonest to break first:\n${briefing.groups.map(groupText).join('\n')}${more}${alone}${offers}${slips}${asks.text}${office}`,
      data,
    }
  },
}

export const getJobPlan: McpTool = {
  name: 'get_job_plan',
  title: 'Job plan',
  description: [
    'IRC\'s plan for a job: where it stands, how it\'s going, what\'s stopping it and whose move it is (ours, someone else\'s and by when, or parked), every date in play (from the emails) — how firm it is and whether the homeowner knows — and when IRC will look at it next.',
    'Use it for "what\'s the plan on IRC…", "whose turn is it on…", "what\'s holding up…", "when\'s the cabinet maker going", "does the homeowner know about Monday".',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { job_number: { type: 'string', description: 'Job number, e.g. IRC1068.' } },
    required: ['job_number'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const job = await jobFromArgs(args, ctx)
    if (isToolResult(job)) return job
    const { data } = await db(ctx).from('jobs').select('plan, planned_at, plan_due_at').eq('tenant_id', ctx.tenantId).eq('id', job.id).maybeSingle()
    const row = data as { plan: JobPlan | null; planned_at: string | null; plan_due_at: string | null } | null
    if (!row?.plan) {
      const on = await plansOn(db(ctx), ctx.tenantId)
      return { text: on ? `${job.job_number} has no plan yet — plan_job makes one.` : `Job plans are off, so ${job.job_number} has no plan.`, data: { job_number: job.job_number, plan: null } }
    }
    return {
      text: `${job.job_number}:\n${planText(row.plan)}${row.plan.next_look_why ? `\nNext look: ${row.plan.next_look_why}` : ''}`,
      data: { job_number: job.job_number, plan: row.plan, planned_at: row.planned_at, next_look_at: row.plan_due_at },
    }
  },
}

export const planJobTool: McpTool = {
  name: 'plan_job',
  title: 'Look at a job again',
  description: 'Has IRC look at a job again now and redo its card from how the job is today — for "have another look at IRC…", "that\'s changed, re-plan Chadwick Street", or after something was done on the job outside its card (add what the owner said as a job note first). Takes up to a minute; reads back what\'s next on the job.',
  inputSchema: {
    type: 'object',
    properties: { job_number: { type: 'string', description: 'Job number, e.g. IRC1068.' } },
    required: ['job_number'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    if (!(await plansOn(db(ctx), ctx.tenantId))) return { text: 'Job cards are off for the office — turn on "Action cards: one per job" in Settings → Automation first.', isError: true }
    const job = await jobFromArgs(args, ctx)
    if (isToolResult(job)) return job
    const out = await planNow(db(ctx), ctx.tenantId, job.id, { size: 'big' })
    if (!out || out.result.error) return { text: `IRC couldn't look at ${job.job_number} just now — it will try again shortly.`, isError: true }
    return { text: nextOnJob(out.card, job.job_number), data: { job_number: job.job_number, card: out.card } }
  },
}
