import { randomUUID } from 'crypto'
import Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import type { McpContext, McpTool } from '@/lib/mcp/server'
import { MCP_TOOLS } from '@/lib/mcp/tools'
import { getJobHistory, getJobSummary } from '@/lib/mcp/tools/jobs'
import { fillJobThreads } from '@/lib/communications/fill-thread'
import { cardActor, CARD_COLUMNS, isPersonsOwn, THEN_TOOL, type ActionCard, type CardStep } from '@/lib/actions/cards'
import { cardLearning, cardSituation } from '@/lib/actions/learning'
import { cardTools, cleanStepArgs, describeStep } from '@/lib/actions/propose'
import { spokenDue } from '@/lib/actions/followups'
import { isFieldAppJob } from '@/lib/jobs/field-app'
import { trackAi } from '@/lib/health/ai-usage'
import { logError } from '@/lib/health/errors'
import { applyPlan, isJobCard, type ApplyResult } from './apply'
import { lookAfter, moveLine, PARKED_FOR, readMove, type Move } from './moves'
import { planText, readCard, readKept, readPlan, readVerdicts, type JobPlan } from './plan'
import { planSettings } from './settings'
import { SITUATION_HINTS, SITUATION_TYPES } from '@/lib/learning/stages'

// The job planner (tech spec §26): one look at the whole job — its file, its
// emails and notes, its card and the waits and checks open on it, the plan it
// had and what has happened since — and one plan back: where it stands, how
// it's going, the dates in play and whether the homeowner knows them, and the
// job's one card: what happened, what it means, and every step that goes out
// (the trade's reply, the other trades, the homeowner, the insurer), recorded
// for the office to confirm with one yes — never run here. It replaces the
// cards each email, wait and check used to make on their own (apply.ts).
//
// Two sizes (triage.ts says which): a small change — one trade, one reply —
// and a change that moves the job. Both run on the light, fast model by
// default (18 Dec 2026): what makes the cards right is what IRC has learnt of
// how the office works (the lessons, cases and manual in the prompt), not a
// bigger model — and the stronger model was nine tenths of the AI spend.
// AI_PLAN_MODEL puts the big ones back on a stronger model.

/** For changes that move the job: other trades, the homeowner, the insurer */
export const PLAN_MODEL = process.env.AI_PLAN_MODEL || 'claude-haiku-5-5'
/** For small changes: one trade, one reply */
export const PLAN_SMALL_MODEL = process.env.AI_PLAN_SMALL_MODEL || 'claude-haiku-5-5'
export const AI_FEATURE = 'job-plan'
/** Model calls per plan before it has to finish */
const MAX_CALLS = 8
/** New steps on the job's card */
const MAX_STEPS = 8
/** The whole job's history (up to this many entries), and its newest emails in full — the planner works from all of it */
const HISTORY_ENTRIES = 300
const FULL_EMAILS = 15

const FINISH: Anthropic.Beta.BetaTool = {
  name: 'finish_plan',
  description: 'Record the job\'s plan. Call it once, last, after recording the steps for each thing to do.',
  input_schema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'Two short sentences: where the job stands and what it is waiting on. Spoken-friendly.' },
      health: { type: 'string', enum: ['calm', 'friction', 'pressure'], description: 'calm: smooth so far. friction: some slips or complaints. pressure: repeated slips, complaints, insurer or homeowner chasing hard.' },
      health_why: { type: 'string', description: 'Why, in a line.' },
      blocker: { type: 'string', description: 'What\'s stopping this job from being finished and paid right now, in a few words: "No painting date yet", "The report isn\'t finished", "Castle\'s question isn\'t answered".' },
      waiting: {
        type: 'array',
        description: 'Everyone outside the office the job is waiting on, each with the day it becomes our move if nothing has come. Give these even when there is also a card. A visit that\'s booked counts: by is the morning after it.',
        items: {
          type: 'object',
          properties: {
            who: { type: 'string', description: 'The person or company: "Pearl Painting".' },
            what: { type: 'string', description: 'What they owe the job: "a start date".' },
            by: { type: 'string', description: 'Perth date it\'s our move to follow up. The day they said, or what the office usually allows (about 2 working days for a reply, 5 for a quote or report), counted from when they were asked; sooner under pressure; past holidays when they\'re shut.' },
            about: { type: 'string', enum: ['quote_decision', 'payment', 'signature', 'other'], description: 'quote_decision, payment of an invoice IRC sent, and signature are never chased; everything else is other.' },
          },
          required: ['who', 'what', 'by', 'about'],
        },
      },
      parked_for: { type: 'string', enum: [...PARKED_FOR], description: 'Only with no card and nobody in waiting: why the job can sit. quote_decision, payment or signature: only that is left, and it isn\'t chased. owner_said: the owner cleared it as not needed or put it off.' },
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
      card: {
        type: 'object',
        description: 'The job\'s one card: what the owner needs to know and decide now, with the steps you recorded (and kept). Leave it out when there is nothing for the owner to do on the job right now.',
        properties: {
          situation_type: { type: 'string', enum: [...SITUATION_TYPES], description: `What the job needs now, the closest one: ${SITUATION_TYPES.map(t => `${t} (${SITUATION_HINTS[t]})`).join('; ')}.` },
          situation_line: { type: 'string', description: 'What\'s going on and what\'s needed, WITHOUT saying what to do — one short spoken sentence: "Homeowner signed and paid the excess; no trades booked yet", "Trufix can\'t make Monday and offers Thursday". The owner may see only this and decide themselves.' },
          title: { type: 'string', description: 'What needs doing, a few words: "Move the plasterer to Fri 11th".' },
          brief: { type: 'string', description: 'What\'s going on, short — one or two spoken sentences: what happened and what it means for the job, with the reason for what you suggest. The title and steps say what to do; the card already shows the address and job number.' },
          desk: { type: 'array', items: { type: 'string' }, description: 'Only what no tool can do: be on site, sign something in person, a call that truly can\'t be a message. Say why IRC can\'t do it. Usually none — reports, quotes, decisions and checks are IRC\'s to do.' },
          checks: {
            type: 'array',
            description: 'What you checked or decided yourself instead of leaving it to the owner, with the evidence: confirmed when the job file or emails show it, assumed when you made the call without proof (say what you went on and what would prove it).',
            items: {
              type: 'object',
              properties: {
                what: { type: 'string', description: 'The thing checked or decided: "Homeowner knows about Monday\'s install", "Accept Trufix\'s new date".' },
                result: { type: 'string', enum: ['confirmed', 'assumed'] },
                why: { type: 'string', description: 'The evidence or reasoning, short: "Trufix\'s email Thu 3 Dec: booked with Wendy" / "no reply from the homeowner; trade usually books direct".' },
              },
              required: ['what', 'result', 'why'],
            },
          },
          breaks_at: { type: 'string', description: 'Perth date or date-time when leaving it undone starts to cost: a trade arriving, an insurer KPI, a promised date.' },
          why_then: { type: 'string', description: 'What breaks then, in a line.' },
          who: { type: 'string', description: 'Who it mainly concerns.' },
        },
        required: ['situation_type', 'situation_line', 'title', 'brief'],
      },
      keep_steps: { type: 'array', items: { type: 'string' }, description: 'Ids of the steps on the job\'s card now that are still right exactly as they are: they stay, drafts and all. Steps not kept are dropped.' },
      existing: {
        type: 'array',
        description: 'A verdict on every other open card, wait and check listed for the job (not the job\'s card).',
        items: {
          type: 'object',
          properties: {
            card_id: { type: 'string' },
            verdict: { type: 'string', enum: ['keep', 'done', 'covered'], description: 'keep: still needed as it is. done: it has happened or no longer matters. covered: the job\'s card now does it.' },
            reason: { type: 'string', description: 'One plain sentence the office reads.' },
          },
          required: ['card_id', 'verdict', 'reason'],
        },
      },
      next_look_at: { type: 'string', description: 'Perth date or date-time to look at the job again even if nothing happens: the morning after a visit to check it went ahead, when a wait is due, before a booking. Within two weeks.' },
      next_look_why: { type: 'string' },
    },
    required: ['summary', 'health', 'blocker', 'waiting', 'existing', 'next_look_at'],
  },
}

export const PLAN_SYSTEM_PROMPT = `You run the jobs of Insurance Repair Co (IRC), a builder doing insurance repairs in Perth (storm and water damage, make safes, assessments, reports, quotes, repairs by trades). For one job at a time you keep its plan: what is going on, what each thing that happened means for the rest of the job, and exactly what the office should do about it. Each job has one card for the owner: what happened, what it means for the job, and everything that has to go out, approved with one yes. The owner works mostly by voice, so you prepare it all.

WHAT'S STOPPING THIS JOB, AND WHOSE MOVE IS IT? Answer this first, every time. Work back from the end: paid ← invoiced ← homeowner's OK and clearance certificate ← works done ← trades booked ← signed ← approved ← report and quote sent ← attended. Find the first thing in the way, from the emails and records, not from the phase alone. Then every open job is one of:
- OUR MOVE: something the office can do now moves it on — answer an email or a question, fix an issue, finish a report or quote, allocate or book a trade, adjust or send an invoice, follow someone up. It gets a card. An email that needs an answer is always our move, whatever phase the job is in, finished or closed too.
- THEIR MOVE: someone outside the office owes the job something. No card; name each in waiting with the day it's our move if nothing comes. Waiting only lasts so long: once that day has passed with nothing heard, it is OUR move — a card with the follow-up drafted, never just a later day.
- PARKED: all that's left is a decision on a quote, a payment or a signature (never chased), or the owner said to leave it. No card.
A job can be both: the painter owes a date and the insurer needs an answer is one card for the answer, with the painter in waiting. "Nothing to do" with nobody waited on and not parked is never right: look again for what's in the way.
If the job's records are behind where it really is (the phase says submit, but the quote went weeks ago), that's ours too: record the step that puts them right, if a tool can.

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
- The job's card: one decision for the owner with every step that goes out. Record a step by calling the action tool (send_email, send_work_order, book_trade_visit, set_follow_up…). Steps are NOT run — they are recorded for the owner to confirm. Usually 1-4 steps.
- If the job already has a card (shown with its steps), rewrite it for the job as it is now: keep_steps lists the steps still right exactly as they are (don't record them again); record only new or changed ones.
- A STEP THAT NEEDS AN EARLIER ONE DONE FIRST: when something can only be prepared once a step before it has run — the work orders don't exist until the quote is approved, so they can't be sent yet; an invoice can't go before it's made — record the earlier step as usual, then call then_step for what follows (e.g. "Send the work orders to the trades"). Don't leave it off the card or say it in the brief instead: the owner says yes to the whole thing at once, and IRC prepares the then-steps, ready to check, the moment the earlier ones are done.
- Before writing an email, read get_office_memory for who it's to and follow it. Emails are short and plain, in the office's voice, with a greeting but NO sign-off or signature (no "Kind regards, IRC"): the company signature is added to every email automatically. Reply in the existing conversation when there is one.
- DO THE WORK, DON'T HAND IT BACK. The owner wants IRC to do everything it possibly can; desk lines ("Yours") are the last resort.
  - A report to write or finish: record update_report with the fields written out in full (from the site notes, photos, field app, emails and job file) — not generate_from_notes, so the owner sees the exact words on the card. Only a report with nothing at all to write from is a desk line.
  - A quote to build or change: record create_quote or edit_quote_items with the lines (find_line_items for library and earlier lines and rates). Mark what you couldn't price in the line's description rather than leaving the quote to the owner.
  - A decision (accept or push back on a date, which trade, whether to chase): make it, record the steps that carry it out, and say the reason in the brief. If it's wrong the owner corrects it on the card, and IRC learns from that.
  - Something to "check" or "confirm": check it yourself with the read tools (emails, notes, work orders, schedule, signing, excess, documents). Put each in checks: confirmed with the evidence, or — when the evidence isn't there — assumed, with what you went on, and carry on as if it's true (adding a step that gets the proof, e.g. asking the trade, when it matters). Never make "check X" or "confirm X" a desk line.
  - Desk lines only for what no tool can do (be on site, sign in person, a call that truly can't be a message), each saying why IRC can't. When rewriting the card, keep the desk lines that are still to do and turn any IRC can now do into steps.
- WHEN THE WORK IS DONE: the homeowner is asked if they're happy with the repairs, usually by text (send_text), and says yes or no. It isn't sent for signature. On a yes, fill out and send the clearance certificate (send_clearance_certificate) with the final invoice to the insurer, on the one card. On a no, sort out what they raised first.
- A work order never sent isn't outstanding by itself: some work turns out not to be needed, or IRC does it in-house. Don't send or chase one only because it's there.
- An invoice showing unpaid isn't proof it's owed: the office reconciles the bank every few months. Never chase it.
- No card when there is nothing for the owner to do: it's their move with the day not yet passed, it's parked, or what came in was a thank-you or a bare acknowledgement. Never "check progress" or "see how it's going".
- breaks_at: when leaving it undone starts to cost. Be concrete: the floorer arrives Monday 7am, so the lockbox code must be sent by Sunday.
- The other cards, waits and checks open on the job are listed: give each a verdict. What the job's card now does is covered.
- THE OFFICE'S OWN TO-DOS AND REMINDERS belong on the job's card, in context with the rest — not beside it. Work each one in where it fits: a step if IRC can do it (an email, a booking, a report or quote drafted), or a desk line only if no tool can (a site visit, a call that can't be a message), worded with what's going on now, and say covered. A to-do still to do means there IS something for the owner: make the card. Say done when it has clearly happened, or the job has moved on so it no longer makes sense (stale, overtaken, irrelevant) — the reason says which, plainly. Keep only when it truly can't go on the card yet.
- "LATER": a reminder the owner set for a coming day about something on the job's card puts it off until then. Leave it off the card until that day, and if nothing else is ours say parked_for owner_said.
- next_look_at: when to look again if nothing happens.
- Use the read tools for anything you need that isn't shown (an email in full, the schedule, a work order, a trade's contact). Don't guess emails or numbers.
- THE OFFICE MANUAL, LESSONS and PAST CASES, if shown, are how this office works and has treated cards like these: follow them (what was taught since the manual was written wins where they differ).
- Then call finish_plan once.

Times are Perth time (AWST). Today is given in the first message.`

const perthNow = (at: Date) => new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Perth', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(at)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** A step that can only be prepared once the ones before it are done (THEN_TOOL) */
const THEN: Anthropic.Beta.BetaTool = {
  name: 'then_step',
  description: 'Record a step that can only be prepared once the steps recorded before it have run — e.g. sending the work orders that approving the quote creates, or sending an invoice once it is made. Say what it is, in a few words. It is prepared, ready for the owner to check, straight after the earlier steps are done.',
  input_schema: {
    type: 'object',
    properties: { what: { type: 'string', description: 'What follows, a few words: "Send the work orders to the trades".' } },
    required: ['what'],
    additionalProperties: false,
  },
}

const toolDef = (t: McpTool): Anthropic.Beta.BetaTool => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema })

type OpenCard = ActionCard & { breaks_at?: string | null }

/** How an open card, wait or check reads to the planner */
export function openLine(c: OpenCard): string {
  const kind = c.source === 'plan' ? 'the job\'s card'
    : c.source === 'followup'
    ? c.follow_up?.kind === 'waiting_on' ? 'waiting on'
    : c.follow_up?.kind === 'watch' ? 'check IRC planned'
    : c.follow_up?.kind === 'todo' ? 'the office\'s own to-do' : 'the office\'s own reminder'
    : c.source === 'appointment' ? 'appointment check-in' : c.starred_by ? 'email the office starred' : 'email card'
  const when = c.status === 'scheduled' && c.due_at ? `due ${spokenDue(c.due_at)}` : c.status === 'queued' || c.status === 'generating' ? 'just came in' : 'on the list now'
  const steps = !c.steps.length ? 'no steps'
    : c.source === 'plan' ? c.steps.map(s => `\n    · [${s.id}] ${s.summary}${s.status ? ` (${s.status})` : ''}`).join('')
    : c.steps.map(s => `${s.summary}${s.status ? ` (${s.status})` : ''}`).join('; ')
  const note = c.follow_up?.note ? ` Note: "${clip(c.follow_up.note, 200)}".` : ''
  const said = c.description ? ` Says: ${clip(c.description.replace(/\s+/g, ' '), 300)}` : ''
  return `- ${c.id} — ${kind}, ${when}${isPersonsOwn(c) ? ' (the office\'s own)' : ''}: ${c.title}. Steps: ${steps}.${note}${said}`
}

type Signal = { at: string; kind: string; text: string }

const SIGNAL_KIND: Record<string, string> = { email_in: 'Email in', email_out: 'Email sent', note: 'Note', done: 'Done', due: 'Due', look: 'Time to look', todo: 'The office\'s to-do came due', overdue: 'Overdue — our move now', told: 'The owner said, on the job\'s card', stalled: 'Stalled' }

export function signalLines(signals: Signal[]): string {
  return signals.length
    ? signals.map(s => `- ${spokenDue(s.at)}: ${SIGNAL_KIND[s.kind] ?? s.kind} — ${s.text}`).join('\n')
    : '- (nothing new: this is the planned look at the job, or its first plan)'
}

/** The owner's words on the job's card, for the planner: they overrule its own view of the job */
export function toldText(told: { said: string; step?: { id: string; summary: string } | null }): string {
  const head = `THE OWNER'S WORDS ON THE JOB'S CARD — DO WHAT THEY ASK\nThey looked at the job's card and said:\n\"\"\"${told.said}\"\"\"`
  return told.step
    ? `${head}\nThey want only the step "${told.step.summary}" (id ${told.step.id}) changed. Record just what replaces it — usually one step, none if they want it dropped. Every other step on the card stays as it is: don't record them again. Keep the title and what's going on unless their words change them, and give the card.`
    : `${head}\nRedo the job's card as they ask: change, add or drop steps, the title, what's going on and the owner's own lines. Their words overrule your own view of the job. Keep (keep_steps) the steps they didn't ask to change that are still right. Give the card, unless they say there's nothing to do on the job now. What they say about how the office works also goes into the plan from now on.`
}

export type PlanResult = { jobId: string; job: string; made: boolean; model?: string; applied?: ApplyResult; error?: string }

type JobRow = { id: string; tenant_id: string; job_number: string; insurer: string | null; plan: JobPlan | null; phase: string | null; phase_step: string | null }

/** Makes the job's plan again from how it is now, and puts it on its cards. Never throws */
export async function planJob(
  db: SupabaseClient,
  tenantId: string,
  jobId: string,
  opts: {
    client?: Pick<Anthropic, 'beta'>
    at?: Date
    signals?: Signal[]
    tools?: McpTool[]
    /** small: one trade, one reply (the cheap model); big: it moves the job */
    size?: 'small' | 'big'
    /** What the first look made of it */
    hint?: string
    /** The owner's words on the job's card (Tell IRC, Re-suggest, redo by voice): the card is redone as they ask — only one step, with step */
    told?: { said: string; step?: { id: string; summary: string } | null }
    /** false: don't first fill the job's conversations from Gmail (lib/communications/fill-thread.ts) */
    fill?: boolean
  } = {},
): Promise<PlanResult> {
  const at = opts.at ?? new Date()
  const model = opts.size === 'small' ? PLAN_SMALL_MODEL : PLAN_MODEL
  const result: PlanResult = { jobId, job: '', made: false, model }
  try {
    const { data: jobRow } = await db.from('jobs').select('id, tenant_id, job_number, insurer, plan, phase, phase_step').eq('tenant_id', tenantId).eq('id', jobId).maybeSingle()
    const job = jobRow as JobRow | null
    // Midcity's jobs are another business's (lib/jobs/field-app.ts)
    if (!job || isFieldAppJob(job)) return result
    result.job = job.job_number

    // Every email of the job's conversations on its feed first, so the plan works from all of them
    if (opts.fill !== false) await fillJobThreads(db, tenantId, jobId)
    const ctx: McpContext = { supabase: db as unknown as SupabaseClient<Database>, tenantId, userId: await cardActor(db, tenantId), via: 'chat' }
    const [file, history, settings, openRes] = await Promise.all([
      getJobSummary.run({ job_number: job.job_number }, ctx),
      getJobHistory.run({ job_number: job.job_number, limit: HISTORY_ENTRIES, full_emails: FULL_EMAILS }, ctx),
      planSettings(db, tenantId),
      db.from('action_queue').select(`${CARD_COLUMNS}, breaks_at`).eq('tenant_id', tenantId).eq('job_id', jobId)
        .in('status', ['scheduled', 'queued', 'generating', 'pending', 'failed']),
    ])
    const open = (openRes.data as OpenCard[] | null) ?? []
    const situation = await cardSituation(db, tenantId, { kind: 'plan', subject: `Plan for ${job.job_number}`, jobId })
    // The manual's page for the job's stage and the next (a plan looks ahead)
    const learning = await cardLearning(db, tenantId, situation, '', { withNext: true })

    const tools = cardTools(opts.tools ?? MCP_TOOLS, 'plan', false)
    const toolDefs: Anthropic.Beta.BetaTool[] = [
      ...tools.map(toolDef),
      THEN,
      FINISH,
    ]
    const messages: Anthropic.Beta.BetaMessageParam[] = [{
      role: 'user',
      content: [
        `Today: ${perthNow(at)}.`,
        `JOB ${job.job_number}`,
        `WHAT HAS HAPPENED SINCE THE LAST PLAN\n${signalLines(opts.signals ?? [])}${opts.hint ? `\nFirst look: ${opts.hint}` : ''}`,
        `THE PLAN AS IT WAS\n${planText(job.plan)}`,
        `THE JOB'S CARD, AND THE OTHER CARDS, WAITS AND CHECKS OPEN ON IT\n${open.map(openLine).join('\n') || '- (none)'}`,
        opts.told ? toldText(opts.told) : '',
        `THE JOB FILE\n${file.text}`,
        `THE JOB'S WHOLE HISTORY (every email in and out, the notes and everything done, newest first; the newest emails in full). Work from all of it: before proposing anything, check it hasn't already been sent, asked, answered or done here — by IRC, the office from Gmail, or anyone\n${history.text}`,
        learning,
      ].filter(Boolean).join('\n\n'),
    }]
    const system = PLAN_SYSTEM_PROMPT.replace('{SLIP}', String(settings.insurerSlipDays))

    const client = opts.client ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    const steps: CardStep[] = []
    let finish: Record<string, unknown> | null = null
    // Whose move it is (moves.ts). Ours with a card on the job once this plan is on it: the one it gives, the one
    // it leaves (one step changed, or the office's now), or another it keeps
    const place = { phase: job.phase ?? null, step: job.phase_step ?? null, at }
    const moveOf = (out: Record<string, unknown>): Move | null => {
      const settled = new Set((Array.isArray(out.existing) ? out.existing as { card_id?: string; verdict?: string }[] : []).filter(v => v?.verdict === 'done' || v?.verdict === 'covered').map(v => v.card_id))
      const stays = open.some(c => ['pending', 'failed'].includes(c.status) && (isJobCard(c) ? !!opts.told?.step || !!c.starred_by || c.steps.some(s => s.ran_at) : !settled.has(c.id)))
      return readMove(out, { ...place, hasCard: !!readCard(out.card) || stays })
    }
    let askedMove = false
    for (let call = 1; call <= MAX_CALLS && !finish; call++) {
      const response = await trackAi({ feature: AI_FEATURE, provider: 'anthropic', model, tenantId, jobId }, () => client.beta.messages.create({
        model,
        max_tokens: 16000,
        system,
        tools: toolDefs,
        tool_choice: { type: 'auto' },
        output_config: { effort: 'medium' },
        cache_control: { type: 'ephemeral' },
        messages,
        ...(model.startsWith('claude-haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }),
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
          if (!moveOf(args) && !askedMove && call < MAX_CALLS) {
            askedMove = true
            isError = true
            text = 'Not recorded: this leaves the job with nothing to do, nobody it\'s waiting on and no reason to be parked. What\'s stopping it from being finished and paid? Call finish_plan again with a card (record its steps first), who it\'s waiting on and by when, or parked_for.'
          } else {
            finish = args
            text = 'Plan recorded.'
          }
        } else if (block.name === THEN.name) {
          const what = typeof args.what === 'string' ? args.what.trim().slice(0, 200) : ''
          if (!what) { text = 'Say what follows.'; isError = true }
          else if (steps.length >= MAX_STEPS) { text = `Not recorded: at most ${MAX_STEPS} new steps on the card.`; isError = true }
          else {
            steps.push({ id: randomUUID(), tool: THEN_TOOL, args: { what }, summary: `Then: ${what}`, kind: 'change' })
            text = `Recorded as step ${steps.length} ("Then: ${what}"): it is prepared once the steps before it are done.`
          }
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
            if (steps.length >= MAX_STEPS) {
              text = `Not recorded: at most ${MAX_STEPS} new steps on the card.`
              isError = true
            } else {
              const recorded = cleanStepArgs(tool, args)
              const { summary, kind } = describeStep(tool, recorded)
              steps.push({ id: randomUUID(), tool: tool.name, args: recorded, summary, kind })
              text = `Recorded as step ${steps.length} ("${summary}") for the owner to confirm. It has NOT been done.`
            }
          }
        }
        results.push({ type: 'tool_result', tool_use_id: block.id, content: text, is_error: isError })
      }
      messages.push({ role: 'user', content: results })
      if (call === MAX_CALLS - 1 && !finish) messages.push({ role: 'user', content: 'That\'s enough looking up — call finish_plan now.' })
    }
    if (!finish) throw new Error('The AI didn\'t finish the plan')

    // Still not said: ours to work out, looked at again tomorrow
    const move = moveOf(finish)
    const plan: JobPlan = { ...readPlan(finish, at, model), ...(move ?? { blocker: 'Not clear what this job needs next', turn: 'ours' as const, waiting: [], parked_for: null }) }
    plan.next_look_at = move ? lookAfter(move, plan.next_look_at!, place) : new Date(at.getTime() + 86_400_000).toISOString()
    plan.ball_with = moveLine(plan)
    const card = readCard(finish.card)
    const jobCard = open.find(isJobCard)
    const pinned = opts.told?.step?.id ?? null
    const kept = pinned
      // One step changed: every other step stays as it is, whatever was kept
      ? new Set((jobCard?.steps ?? []).filter(s => s.id !== pinned).map(s => s.id))
      : readKept(finish.keep_steps, new Set((jobCard?.steps ?? []).filter(s => !s.ran_at).map(s => s.id)))
    const verdicts = readVerdicts(finish.existing, new Set(open.filter(c => !isJobCard(c)).map(c => c.id)))
    // Steps recorded with no card to put them on are dropped, not guessed onto another card
    result.applied = await applyPlan(db, { tenantId, job, open, plan, card, steps: card || pinned ? steps : [], kept, verdicts, at, told: opts.told ? { stepId: pinned } : undefined })
    result.made = true
    // By its type's stage (§24.13): a supervised card tells the owner's phone it's ready to check; an alone one runs
    if (card && steps.length) {
      const { afterJobCard } = await import('@/lib/actions/stage-cards')
      await afterJobCard(db, tenantId, jobId, { newSteps: steps.length, told: !!opts.told })
    }
    return result
  } catch (err) {
    await logError('job-plan', err, { tenantId, detail: { jobId } })
    // Looked at again in an hour rather than lost
    await db.from('jobs').update({ plan_due_at: new Date(at.getTime() + 3_600_000).toISOString() }).eq('id', jobId)
    return { ...result, error: err instanceof Error ? err.message : String(err) }
  }
}

