import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpTool, McpToolResult } from '@/lib/mcp/server'
import { isToolResult, jobFromArgs } from '@/lib/mcp/tools/excess'
import { buildBriefing, type BriefingGroup } from '@/lib/plans/briefing'
import { planText, type JobPlan } from '@/lib/plans/plan'
import { plansOn } from '@/lib/plans/settings'

// Job plans by voice (tech spec §26): the briefing — what needs the owner,
// job by job, soonest to break first, each card a package of steps approved
// with one yes (confirm_action_card) — a job's plan (where it stands, the
// dates in play and whether the homeowner knows), and asking IRC to look at a
// job again now.

const DEFAULT_JOBS = 3
const MAX_JOBS = 10
const db = (ctx: Parameters<McpTool['run']>[1]) => ctx.supabase as unknown as SupabaseClient

const HEALTH: Record<string, string> = { calm: 'going smoothly', friction: 'some friction', pressure: 'under pressure' }

function groupText(g: BriefingGroup, i: number): string {
  const head = g.job_number
    ? `${i + 1}. ${g.job_number}${g.address ? `, ${g.address}` : ''}${g.health ? ` (${HEALTH[g.health]})` : ''}${g.summary ? ` — ${g.summary}` : ''}`
    : `${i + 1}. Not on a job`
  const cards = g.cards.map(c => {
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
    'Go job by job: say the job and its first card short and sharp, then ask "Do all that?". A plain yes runs every step: confirm_action_card with the card_id. If the owner asks about a step, answer; if they change any step, say back the whole changed package and wait for a fresh yes before anything goes. "Next" moves on and changes nothing.',
    'Cards not on a job (new orders, admin) come in the same order. jobs: how many jobs to give (default 3).',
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
    const briefing = await buildBriefing(db(ctx), ctx.tenantId, { limit })
    if (!briefing.groups.length) return { text: 'Nothing needs you right now.', data: { ...briefing } }
    const more = briefing.more_groups ? `\n…and ${briefing.more_groups} more after these.` : ''
    return {
      text: `${briefing.cards} card${briefing.cards === 1 ? '' : 's'} on the list. Soonest to break first:\n${briefing.groups.map(groupText).join('\n')}${more}`,
      data: { ...briefing },
    }
  },
}

export const getJobPlan: McpTool = {
  name: 'get_job_plan',
  title: 'Job plan',
  description: [
    'IRC\'s plan for a job: where it stands, how it\'s going, who has the ball, every date in play (from the emails) — how firm it is and whether the homeowner knows — and when IRC will look at it next.',
    'Use it for "what\'s the plan on IRC…", "when\'s the cabinet maker going", "does the homeowner know about Monday".',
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
  description: 'Has IRC look at a job again now and redo its plan and cards from how the job is today — for "have another look at IRC…", "that\'s changed, re-plan Chadwick Street", or after the owner tells IRC something new (add it as a job note first). It takes a minute or two; then get_briefing or get_job_plan shows it.',
  inputSchema: {
    type: 'object',
    properties: { job_number: { type: 'string', description: 'Job number, e.g. IRC1068.' } },
    required: ['job_number'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    if (!(await plansOn(db(ctx), ctx.tenantId))) return { text: 'Job plans are off for the office — turn them on in Settings → Automation first.', isError: true }
    const job = await jobFromArgs(args, ctx)
    if (isToolResult(job)) return job
    // Due now: the minute cron takes it next (or once the job goes quiet, if things are still landing on it)
    await db(ctx).from('jobs').update({ plan_due_at: new Date().toISOString() }).eq('tenant_id', ctx.tenantId).eq('id', job.id)
    return { text: `IRC will look at ${job.job_number} again in the next few minutes.`, data: { job_number: job.job_number } }
  },
}
