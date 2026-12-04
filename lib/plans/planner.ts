import { randomUUID } from 'crypto'
import Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import type { McpContext, McpTool } from '@/lib/mcp/server'
import { MCP_TOOLS } from '@/lib/mcp/tools'
import { getJobHistory, getJobSummary } from '@/lib/mcp/tools/jobs'
import { cardActor, CARD_COLUMNS, isPersonsOwn, type ActionCard, type CardStep } from '@/lib/actions/cards'
import { cardLearning, cardSituation } from '@/lib/actions/learning'
import { cardTools, describeStep } from '@/lib/actions/propose'
import { spokenDue } from '@/lib/actions/followups'
import { isFieldAppJob } from '@/lib/jobs/field-app'
import { trackAi } from '@/lib/health/ai-usage'
import { logError } from '@/lib/health/errors'
import { applyPlan, type ApplyResult } from './apply'
import { planText, readItems, readPlan, readVerdicts, type JobPlan } from './plan'
import { planSettings } from './settings'

// The job planner (tech spec §26): one look at the whole job — its file, its
// emails and notes, the cards and waits already open on it, the plan it had
// and what has happened since — and one plan back: where it stands, how it's
// going, the dates in play and whether the homeowner knows them, and the next
// things to do. Each thing to do is a card carrying every step that goes out
// for it, the knock-on ones too (the trade's reply, the other trades, the
// homeowner, the insurer), recorded for the office to confirm with one yes —
// never run here. It replaces the cards that each email, wait and check used
// to make on their own (apply.ts).

export const PLAN_MODEL = process.env.AI_PLAN_MODEL || 'claude-opus-5-5'
export const AI_FEATURE = 'job-plan'
/** Model calls per plan before it has to finish */
const MAX_CALLS = 8
/** Steps across a plan's cards, and on one card */
const MAX_STEPS = 16
const MAX_STEPS_PER_ITEM = 6
const HISTORY_ENTRIES = 40

const FINISH: Anthropic.Beta.BetaTool = {
  name: 'finish_plan',
  description: 'Record the job\'s plan. Call it once, last, after recording the steps for each thing to do.',
  input_schema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'Two short sentences: where the job stands and what it is waiting on. Spoken-friendly.' },
      health: { type: 'string', enum: ['calm', 'friction', 'pressure'], description: 'calm: smooth so far. friction: some slips or complaints. pressure: repeated slips, complaints, insurer or homeowner chasing hard.' },
      health_why: { type: 'string', description: 'Why, in a line.' },
      ball_with: { type: 'string', description: 'Who has the ball and for what: "Trufix — confirming Monday\'s install".' },
      dates: {
        type: 'array',
        description: 'Every date in play on the job from its emails, notes and schedule: visits, installs, deliveries, promises. Leave out ones long past and done.',
        items: {
          type: 'object',
          properties: {
            what: { type: 'string', description: 'What happens: "Cabinet install", "Electrician reconnect".' },
            who: { type: 'string' },
            when: { type: 'string', description: 'Perth date "2026-12-07", or "2026-12-07T07:30" with a time.' },
            firmness: { type: 'string', enum: ['suggested', 'offered', 'agreed', 'booked_with_homeowner', 'done', 'cancelled'] },
            homeowner_knows: { type: 'string', enum: ['yes', 'no', 'unsure', 'not_needed'] },
            source: { type: 'string', description: 'Where it came from: "Trufix email, Thu 3 Dec".' },
          },
          required: ['what', 'when', 'firmness', 'homeowner_knows'],
        },
      },
      items: {
        type: 'array',
        description: 'The things to do now, usually 0-3, most pressing first. Each becomes one card the owner approves with one yes. Its steps are the action tools you called with this item\'s key in for_item.',
        items: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Short and stable, e.g. "electrician-date". Reuse an open plan card\'s key to rewrite that card.' },
            title: { type: 'string', description: 'What to do, a few words: "Move the reconnect to Tue 8th".' },
            brief: { type: 'string', description: 'At most three short spoken sentences: what happened, what it means for the job, what you suggest — with the reason for pushing back or accepting.' },
            lane: { type: 'string', enum: ['decide', 'desk', 'pay'], description: 'decide: messages or changes the owner approves. desk: work only they do (finish a report or quote) — no steps. pay: a bill to pay.' },
            breaks_at: { type: 'string', description: 'Perth date or date-time when leaving it undone starts to cost: a trade arriving, an insurer KPI, a promised date, a bill\'s due date.' },
            why_then: { type: 'string', description: 'What breaks then, in a line.' },
            who: { type: 'string', description: 'Who it mainly concerns.' },
          },
          required: ['key', 'title', 'brief', 'lane'],
        },
      },
      existing: {
        type: 'array',
        description: 'A verdict on every open card, wait and check listed for the job.',
        items: {
          type: 'object',
          properties: {
            card_id: { type: 'string' },
            verdict: { type: 'string', enum: ['keep', 'done', 'covered'], description: 'keep: still needed as it is. done: it has happened or no longer matters. covered: one of your items now does it (give covered_by).' },
            reason: { type: 'string', description: 'One plain sentence the office reads.' },
            covered_by: { type: 'string', description: 'For covered: the key of the item that does it.' },
          },
          required: ['card_id', 'verdict', 'reason'],
        },
      },
      next_look_at: { type: 'string', description: 'Perth date or date-time to look at the job again even if nothing happens: the morning after a visit to check it went ahead, when a wait is due, before a booking. Within two weeks.' },
      next_look_why: { type: 'string' },
    },
    required: ['summary', 'health', 'items', 'existing', 'next_look_at'],
  },
}

export const PLAN_SYSTEM_PROMPT = `You run the jobs of Insurance Repair Co (IRC), a builder doing insurance repairs in Perth (storm and water damage, make safes, assessments, reports, quotes, repairs by trades). For one job at a time you keep its plan: what is going on, what each thing that happened means for the rest of the job, and exactly what the office should do about it. The owner works mostly by voice and approves each thing to do with one yes, so you prepare everything that has to go out.

LOOK SIDEWAYS. One thing coming in usually means several going out. For whatever has happened since the last plan (listed), ask:
- What does it change? Follow the order of the work: a trade's date moving moves whatever depends on it. Typical order: make safe, strip-out and drying, then plumbing and electrical disconnects and rough-ins, carpentry and plaster, cabinets, tiling, painting, floor coverings last, then reconnects and fit-offs, then clean and completion. Trades often say in their emails what has to come first ("will the skirting and painting be done before the carpet on the 17th?"): believe the job's emails over the typical order.
- Who needs to know: the other trades whose days move, the homeowner when it changes an attendance date or time they need to be there for, the insurer when the job slips.
- How big is it? Absorb it (a couple of things rearranged, no fuss), push back (the date matters: ask the trade to make it work), or replace the trade (find_contact for another of the same trade; prefer ones the office has used). Decide from how the job is going and the trade's record in the emails: a calm job and a reliable trade with a small slip, accept and rearrange; a job under pressure (complaints, insurer chasing, slips already), push back and say why. Put your reason in the brief in a few words.

THE HOMEOWNER. For each booking work out whether the homeowner knows:
- yes: the trade said they booked it with the insured ("I've phoned Wendy and booked in"), the homeowner confirmed it, or we told them. Then nothing to the homeowner.
- no: the date came from us or another trade and nothing has gone to the homeowner. Then tell them (if there is an email for them), or ask the trade to arrange it with them.
- unsure: a trade gave a date without saying they spoke to the homeowner. Then in the reply to that trade ask them to make sure the homeowner knows, and say IRC will let the other trades know.

THE INSURER. Tell the insurer when the job slips more than {SLIP} days past what they were last told, or a date promised to them will be missed. Insurers chase for "an update on the repair schedule" when they've heard nothing: when the plan changes materially during repairs and the insurer hasn't had an update in over a week, include a short update to them. Keep to the insurer's KPIs in the job file.

THE OWNER IS AWAY, WORKING REMOTELY AT ODD HOURS. He does not make phone calls. Everything goes in writing (email). If something truly needs a call, say who and the number in the brief and propose no step for it.

WHAT TO RECORD.
- Each thing to do is an item: one decision for the owner, with every step that goes out for it. Record a step by calling the action tool (send_email, send_work_order, book_trade_visit, set_follow_up…) with for_item set to the item's key. Steps are NOT run — they are recorded for the owner to confirm. Most items have 1-4 steps.
- Before writing an email, read get_office_memory for who it's to and follow it. Emails are short and plain, in the office's voice, signed off as the office. Reply in the existing conversation when there is one.
- Desk work only the owner does (finish a report or quote after a visit): lane desk, no steps.
- Few items: usually none to three. Nothing to do is the right answer when the job is simply waiting on someone with a follow-up set. Never "check progress" or "see how it's going".
- breaks_at: when leaving it undone starts to cost. Be concrete: the floorer arrives Monday 7am, so the lockbox code must be sent by Sunday.
- The open cards, waits and checks already on the job are listed: give each a verdict. Don't make a new item for what one of them already asks — keep it, or make your item and mark it covered. The office's own to-dos and reminders: keep (or done only if it clearly happened). An item with the same key as an open plan card rewrites that card.
- next_look_at: when to look again if nothing happens.
- Use the read tools for anything you need that isn't shown (an email in full, the schedule, a work order, a trade's contact). Don't guess emails or numbers.
- LESSONS and PAST CASES, if shown, are how the office has treated cards like these: follow them.
- Then call finish_plan once.

Times are Perth time (AWST). Today is given in the first message.`

const perthNow = (at: Date) => new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Perth', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Every action tool, with for_item added so the step can be put on the right card */
function stepToolDef(t: McpTool): Anthropic.Beta.BetaTool {
  const schema = t.inputSchema as { type?: string; properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean }
  return {
    name: t.name,
    description: t.description,
    input_schema: {
      ...schema,
      type: 'object',
      properties: { ...(schema.properties ?? {}), for_item: { type: 'string', description: 'The key of the item this step belongs to.' } },
      required: [...(schema.required ?? []), 'for_item'],
    } as Anthropic.Beta.BetaTool.InputSchema,
  }
}

type OpenCard = ActionCard & { breaks_at?: string | null }

/** How an open card, wait or check reads to the planner */
export function openLine(c: OpenCard): string {
  const kind = c.source === 'plan' ? `plan card (key ${(c.source_ref ?? '').split(':').slice(1).join(':')})`
    : c.source === 'followup'
    ? c.follow_up?.kind === 'waiting_on' ? 'waiting on'
    : c.follow_up?.kind === 'watch' ? 'check IRC planned'
    : c.follow_up?.kind === 'todo' ? 'the office\'s own to-do' : 'the office\'s own reminder'
    : c.source === 'appointment' ? 'appointment check-in' : c.starred_by ? 'email the office starred' : 'email card'
  const when = c.status === 'scheduled' && c.due_at ? `due ${spokenDue(c.due_at)}` : c.status === 'queued' || c.status === 'generating' ? 'just came in' : 'on the list now'
  const steps = c.steps.length ? c.steps.map(s => `${s.summary}${s.status ? ` (${s.status})` : ''}`).join('; ') : 'no steps'
  const note = c.follow_up?.note ? ` Note: "${clip(c.follow_up.note, 200)}".` : ''
  const said = c.description ? ` Says: ${clip(c.description.replace(/\s+/g, ' '), 300)}` : ''
  return `- ${c.id} — ${kind}, ${when}${isPersonsOwn(c) ? ' (the office\'s own)' : ''}: ${c.title}. Steps: ${steps}.${note}${said}`
}

type Signal = { at: string; kind: string; text: string }

const SIGNAL_KIND: Record<string, string> = { email_in: 'Email in', email_out: 'Email sent', note: 'Note', done: 'Done', due: 'Due', look: 'Time to look' }

export function signalLines(signals: Signal[]): string {
  return signals.length
    ? signals.map(s => `- ${spokenDue(s.at)}: ${SIGNAL_KIND[s.kind] ?? s.kind} — ${s.text}`).join('\n')
    : '- (nothing new: this is the planned look at the job, or its first plan)'
}

export type PlanResult = { jobId: string; job: string; made: boolean; applied?: ApplyResult; error?: string }

type JobRow = { id: string; tenant_id: string; job_number: string; insurer: string | null; plan: JobPlan | null }

/** Makes the job's plan again from how it is now, and puts it on its cards. Never throws */
export async function planJob(
  db: SupabaseClient,
  tenantId: string,
  jobId: string,
  opts: { client?: Pick<Anthropic, 'beta'>; at?: Date; signals?: Signal[]; tools?: McpTool[] } = {},
): Promise<PlanResult> {
  const at = opts.at ?? new Date()
  const result: PlanResult = { jobId, job: '', made: false }
  try {
    const { data: jobRow } = await db.from('jobs').select('id, tenant_id, job_number, insurer, plan').eq('tenant_id', tenantId).eq('id', jobId).maybeSingle()
    const job = jobRow as JobRow | null
    // Midcity's jobs are another business's (lib/jobs/field-app.ts)
    if (!job || isFieldAppJob(job)) return result
    result.job = job.job_number

    const ctx: McpContext = { supabase: db as unknown as SupabaseClient<Database>, tenantId, userId: await cardActor(db, tenantId), via: 'chat' }
    const [file, history, settings, openRes] = await Promise.all([
      getJobSummary.run({ job_number: job.job_number }, ctx),
      getJobHistory.run({ job_number: job.job_number, limit: HISTORY_ENTRIES }, ctx),
      planSettings(db, tenantId),
      db.from('action_queue').select(`${CARD_COLUMNS}, breaks_at`).eq('tenant_id', tenantId).eq('job_id', jobId)
        .in('status', ['scheduled', 'queued', 'generating', 'pending', 'failed']),
    ])
    const open = (openRes.data as OpenCard[] | null) ?? []
    const situation = await cardSituation(db, tenantId, { kind: 'plan', subject: `Plan for ${job.job_number}`, jobId })
    const learning = await cardLearning(db, tenantId, situation, '')

    const tools = cardTools(opts.tools ?? MCP_TOOLS, 'plan', false)
    const toolDefs: Anthropic.Beta.BetaTool[] = [
      ...tools.map(t => t.annotations.readOnlyHint
        ? { name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema }
        : stepToolDef(t)),
      FINISH,
    ]
    const messages: Anthropic.Beta.BetaMessageParam[] = [{
      role: 'user',
      content: [
        `Today: ${perthNow(at)}.`,
        `JOB ${job.job_number}`,
        `WHAT HAS HAPPENED SINCE THE LAST PLAN\n${signalLines(opts.signals ?? [])}`,
        `THE PLAN AS IT WAS\n${planText(job.plan)}`,
        `OPEN CARDS, WAITS AND CHECKS ON THIS JOB\n${open.map(openLine).join('\n') || '- (none)'}`,
        `THE JOB FILE\n${file.text}`,
        `THE JOB'S HISTORY (emails, notes and what was done, newest first)\n${history.text}`,
        learning,
      ].filter(Boolean).join('\n\n'),
    }]
    const system = PLAN_SYSTEM_PROMPT.replace('{SLIP}', String(settings.insurerSlipDays))

    const client = opts.client ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    const steps = new Map<string, CardStep[]>()
    let total = 0
    let finish: Record<string, unknown> | null = null
    for (let call = 1; call <= MAX_CALLS && !finish; call++) {
      const response = await trackAi({ feature: AI_FEATURE, provider: 'anthropic', model: PLAN_MODEL, tenantId, jobId }, () => client.beta.messages.create({
        model: PLAN_MODEL,
        max_tokens: 16000,
        system,
        tools: toolDefs,
        tool_choice: { type: 'auto' },
        output_config: { effort: 'medium' },
        cache_control: { type: 'ephemeral' },
        messages,
        ...(PLAN_MODEL.startsWith('claude-haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }),
      } as Anthropic.Beta.MessageCreateParamsNonStreaming))
      messages.push({ role: 'assistant', content: response.content as Anthropic.Beta.BetaContentBlockParam[] })
      if (response.stop_reason === 'pause_turn') continue
      if (response.stop_reason !== 'tool_use') {
        if (call < MAX_CALLS) {
          messages.push({ role: 'user', content: 'Call finish_plan now with the plan.' })
          continue
        }
        break
      }

      const results: Anthropic.Beta.BetaToolResultBlockParam[] = []
      for (const block of response.content) {
        if (block.type !== 'tool_use') continue
        const args = block.input && typeof block.input === 'object' ? { ...(block.input as Record<string, unknown>) } : {}
        let text: string
        let isError = false
        if (block.name === FINISH.name) {
          finish = args
          text = 'Plan recorded.'
        } else {
          const tool = tools.find(t => t.name === block.name)
          if (!tool) {
            text = `There is no tool called ${block.name}.`
            isError = true
          } else if (tool.annotations.readOnlyHint) {
            try {
              const out = await tool.run(args, ctx)
              text = out.data ? `${out.text}\n${JSON.stringify(out.data)}` : out.text
              isError = !!out.isError
            } catch (err) {
              console.error(`[job-plan] ${tool.name} failed:`, err)
              text = `${tool.title} hit an error.`
              isError = true
            }
          } else {
            const item = typeof args.for_item === 'string' ? args.for_item.trim() : ''
            delete args.for_item
            const onItem = steps.get(item) ?? []
            if (!item) {
              text = 'Not recorded: give for_item, the key of the item this step belongs to.'
              isError = true
            } else if (total >= MAX_STEPS || onItem.length >= MAX_STEPS_PER_ITEM) {
              text = `Not recorded: at most ${MAX_STEPS_PER_ITEM} steps a card and ${MAX_STEPS} a plan.`
              isError = true
            } else {
              const { summary, kind } = describeStep(tool, args)
              onItem.push({ id: randomUUID(), tool: tool.name, args, summary, kind })
              steps.set(item, onItem)
              total++
              text = `Recorded on "${item}" as step ${onItem.length} ("${summary}") for the owner to confirm. It has NOT been done.`
            }
          }
        }
        results.push({ type: 'tool_result', tool_use_id: block.id, content: text, is_error: isError })
      }
      messages.push({ role: 'user', content: results })
      if (call === MAX_CALLS - 1 && !finish) messages.push({ role: 'user', content: 'That\'s enough looking up — call finish_plan now.' })
    }
    if (!finish) throw new Error('The AI didn\'t finish the plan')

    const plan = readPlan(finish, at, PLAN_MODEL)
    const items = readItems(finish.items)
    const verdicts = readVerdicts(finish.existing, new Set(open.map(c => c.id)))
    // Steps recorded for a key the plan then left out are dropped, not guessed onto another card
    result.applied = await applyPlan(db, { tenantId, job, open, plan, items, steps, verdicts, at })
    result.made = true
    return result
  } catch (err) {
    await logError('job-plan', err, { tenantId, detail: { jobId } })
    // Looked at again in an hour rather than lost
    await db.from('jobs').update({ plan_due_at: new Date(at.getTime() + 3_600_000).toISOString() }).eq('id', jobId)
    return { ...result, error: err instanceof Error ? err.message : String(err) }
  }
}

