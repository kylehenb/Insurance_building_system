import type { SupabaseClient } from '@supabase/supabase-js'
import { teachFromCard } from '@/lib/actions/teach'
import { isSkipReason } from '@/lib/actions/learning'
import { MAX_SAID, spokenTakeaways } from '@/lib/learning/debrief'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { CATEGORIES, cardForThread, cardsForThreads, getCard, isCategory, listCards, markCardDone, reopenCard, setCardCategory, skipCard, starThread, updateCardText, withContext, type ActionCard, type CardView, type CardWithContext } from '@/lib/actions/cards'
import { addStep, removeSteps, saveStepEdits } from '@/lib/actions/steps'
import { resuggestCard, resuggestStep } from '@/lib/actions/propose'
import { CardError, confirmCard, type StepChoice } from '@/lib/actions/confirm'
import { spokenDate } from '@/lib/mcp/tools/work-orders'
import { messageText } from '@/lib/mail/message'
import { SIGNATURE_LOGO_TOKEN } from '@/lib/email/rich-text'

// Action cards by voice (and in the assistant chat) — the Action cards view's
// own functions (lib/actions): what needs doing (the starred list, by star),
// one card's steps and draft email, Do the steps, Skip, editing a card
// (its title, star, steps, or remade by the AI), and starring an email. Each step still
// runs through callTool as the user, with its own permission, approval and
// log entry.

const DEFAULT_LIST = 10
const MAX_LIST = 25
const VIEWS: CardView[] = ['pending', 'done']
const categoryLabel = (key: string) => CATEGORIES.find(c => c.key === key)?.label ?? key
const CARD_ID_RE = /^[0-9a-f-]{36}$/i
/** Fields a step's changes may set — confirmCard keeps only the ones its tool allows */
const CHANGE_FIELDS = ['to', 'cc', 'bcc', 'subject', 'body', 'send_at', 'note', 'job_number', 'filing'] as const

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const db = (ctx: McpContext) => ctx.supabase as unknown as SupabaseClient

const STATE: Record<string, string> = {
  queued: 'still being read',
  generating: 'still being read',
  running: 'steps running now',
  failed: 'stopped — a step failed',
  done: 'done',
  skipped: 'cleared',
  no_action: 'nothing needed',
}

const priorityWord = (p: number | null) => ((p ?? 50) >= 90 ? 'urgent' : (p ?? 50) <= 20 ? 'low' : null)

/** A watched job card (§24.13): what's going on, and that the owner says what to do */
const WATCH_NOTE = 'IRC is learning this kind of job: ask the owner what they want done and do it with the tools (put their words in owner_said). IRC\'s own guess stays hidden unless they ask (read_action_card with show_guess).'

function cardLine(c: CardWithContext, i: number): string {
  if (c.watching) {
    const about = c.job?.job_number ? ` (${c.job.job_number}${c.job.property_address ? `, ${c.job.property_address}` : ''})` : ''
    return `${i + 1}. ${c.situation?.line || c.title}${about} [IRC watching${priorityWord(c.priority) ? `, ${priorityWord(c.priority)}` : ''}].`
  }
  const about = [c.job?.job_number, c.conversation ? `${c.conversation.from ?? 'unknown'}: "${c.conversation.subject || '(no subject)'}"` : null].filter(Boolean).join(', ')
  const flags = [categoryLabel(c.category), priorityWord(c.priority), c.status !== 'pending' ? STATE[c.status] : null, c.outcome].filter(Boolean)
  const steps = c.steps.length ? ` Steps: ${c.steps.map(s => s.summary).join('; ')}.` : ''
  return `${i + 1}. ${c.title}${about ? ` (${about})` : ''}${flags.length ? ` [${flags.join(', ')}]` : ''}.${steps}`
}

const cardData = (c: CardWithContext) => ({
  card_id: c.id,
  // A watched job card shows what's going on, not IRC's guess (§24.13)
  title: c.watching ? c.situation?.line || c.title : c.title,
  watching: !!c.watching,
  status: c.status,
  category: c.category,
  category_label: categoryLabel(c.category),
  starred_by_user: !!c.starred_by,
  priority: priorityWord(c.priority) ?? 'normal',
  job_number: c.job?.job_number ?? null,
  conversation_id: c.source === 'email' ? c.source_ref : null,
  from: c.conversation?.from ?? null,
  subject: c.conversation?.subject ?? null,
  summary: c.watching ? c.situation?.line ?? null : c.description,
  steps: c.watching ? [] : c.steps.map(s => ({ step_id: s.id, summary: s.summary, kind: s.kind, status: s.status ?? 'to do' })),
  outcome: c.outcome,
  error: c.error_log,
})

async function findCard(args: Record<string, unknown>, ctx: McpContext): Promise<CardWithContext | McpToolResult> {
  const id = str(args.card_id)
  const conversation = str(args.conversation_id)
  const card = id
    ? CARD_ID_RE.test(id) ? await getCard(db(ctx), ctx.tenantId, id) : null
    : conversation ? await cardForThread(db(ctx), ctx.tenantId, conversation) : undefined
  if (card === undefined) return { text: 'Which card? Give card_id from list_action_cards (or conversation_id).', isError: true }
  if (!card) return { text: id ? 'Card not found — use list_action_cards for its id.' : 'That conversation has no action card.', isError: true }
  return (await withContext(db(ctx), ctx.tenantId, [card]))[0]
}

const isResult = (v: unknown): v is McpToolResult => !!v && typeof v === 'object' && 'text' in v && !('steps' in v)

export const listActionCards: McpTool = {
  name: 'list_action_cards',
  title: 'List action cards',
  description: [
    'The action cards — the to-do list of starred emails, most urgent first, as on the dashboard. The AI makes one for each incoming email that needs doing (from the email and its job file, with suggested steps — a reply, filing it on a job, a job note… — that only run when confirmed), and the user stars others themselves.',
    'Each has a category (its star): Invoices to pay (invoice), Attend and Submit (attend_submit — sites to attend, reports or quotes to submit), Everything else (other). category filters to one.',
    'view: pending (default — needs action) or done. Use read_action_card for a card\'s full steps and draft email, confirm_action_card to do them, update_action_card to fix its title or steps, clear_action_card when there\'s nothing more to do. Going through them: "next", "skip" or "move on" just means read the next card — nothing changes; "later" means remind_me / set a follow-up on it; "clear" (or "that\'s done", "get rid of it") is clear_action_card.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      view: { type: 'string', enum: VIEWS },
      category: { type: 'string', enum: CATEGORIES.map(c => c.key), description: 'Only this star.' },
      limit: { type: 'number', description: `How many (default ${DEFAULT_LIST}, max ${MAX_LIST}).` },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  permission: 'mail.view',

  async run(args, ctx): Promise<McpToolResult> {
    const view = VIEWS.includes(args.view as CardView) ? (args.view as CardView) : 'pending'
    const limit = Math.min(MAX_LIST, Math.max(1, Math.round(Number(args.limit) || DEFAULT_LIST)))
    const category = isCategory(args.category) ? args.category : null
    const all = await listCards(db(ctx), ctx.tenantId, view, { category })
    const cards = await withContext(db(ctx), ctx.tenantId, all.slice(0, limit))
    const what = category ? `${categoryLabel(category)} card` : 'action card'
    if (!cards.length) {
      return { text: view === 'pending' ? `No ${what}s need you right now.` : `No done ${what}s.`, data: { view, category, cards: [] } }
    }
    const heading = view === 'pending'
      ? `${all.length} ${what}${all.length === 1 ? '' : 's'} need${all.length === 1 ? 's' : ''} you${all.length > cards.length ? ` — the first ${cards.length}` : ''}:`
      : `Done ${what}s:`
    const watched = cards.some(c => c.watching)
    return { text: [heading, ...cards.map(cardLine), ...(watched ? ['', `Cards marked "IRC watching": ${WATCH_NOTE}`] : [])].join('\n'), data: { view, category, total: all.length, cards: cards.map(cardData) } }
  },
}

export const readActionCard: McpTool = {
  name: 'read_action_card',
  title: 'Read action card',
  description: [
    'One action card in full: what the email says, why these steps, and each step exactly as it would run — including the drafted email (to, subject, body).',
    'Give card_id from list_action_cards, or conversation_id from list_mailbox for that conversation\'s card. Read this before confirm_action_card so you can read the steps back.',
    'A job card IRC is still learning ("IRC watching") shows only what\'s going on: ask the owner what they want done, read back what you\'ll do, then do it with the action tools (IRC learns from it). Only if the owner asks what IRC would do, read it again with show_guess: true.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      card_id: { type: 'string', description: 'card_id from list_action_cards.' },
      conversation_id: { type: 'string', description: 'Or the conversation it\'s about.' },
      show_guess: { type: 'boolean', description: 'true only when the owner asks what IRC would do on a card IRC is watching: shows its steps (IRC notes its guess was seen).' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  permission: 'mail.view',

  async run(args, ctx): Promise<McpToolResult> {
    let card = await findCard(args, ctx)
    if (isResult(card)) return card
    if (card.watching && args.show_guess === true) {
      const { revealGuess } = await import('@/lib/learning/guesses')
      await revealGuess(db(ctx), ctx.tenantId, card.id)
      card = { ...card, watching: false }
    }
    if (card.watching) {
      return {
        text: [
          `${card.job ? `${card.job.job_number}${card.job.property_address ? `, ${card.job.property_address}` : ''}: ` : ''}${card.situation?.line || card.title}.`,
          card.changed_since?.length ? `Since then: ${card.changed_since.map(c => c.line).join('; ')}` : '',
          WATCH_NOTE,
        ].filter(Boolean).join('\n'),
        data: cardData(card),
      }
    }
    const stepLines = card.steps.map((s, i) => {
      const a = s.args
      const lines = [`Step ${i + 1}${s.status ? ` (${s.status})` : ''}: ${s.summary}.`]
      if (s.tool === 'send_email' && s.draft) {
        // Edited in the app's composer: that draft is what will go
        const d = s.draft
        lines.push(`Edited in the app. To: ${d.to || 'no one yet'}${d.cc ? `, cc ${d.cc}` : ''}`, `Subject: ${d.subject || '(no subject)'}`, `Body:\n${messageText({ text: '', html: d.html }).split('\n').filter(l => l.trim() !== SIGNATURE_LOGO_TOKEN).join('\n')}`)
      } else if (s.tool === 'send_email') {
        if (str(a.to)) lines.push(`To: ${str(a.to)}${str(a.cc) ? `, cc ${str(a.cc)}` : ''}`)
        if (str(a.subject)) lines.push(`Subject: ${str(a.subject)}`)
        if (str(a.body)) lines.push(`Body:\n${str(a.body)}`)
        if (a.attach_email_photos) lines.push('Attached: the photos from the email conversation, saved to the job as it goes.')
      } else if (s.tool === 'add_job_note' && str(a.note)) {
        lines.push(`Note: ${str(a.note)}`)
      }
      if (s.result) lines.push(`Result: ${s.result}`)
      return lines.join('\n')
    })
    return {
      text: [
        `${card.title}${card.job ? ` — ${card.job.job_number}` : ''} [${categoryLabel(card.category)}${card.status !== 'pending' ? `, ${STATE[card.status]}` : ''}].`,
        card.conversation ? `From ${card.conversation.from ?? 'unknown'}, "${card.conversation.subject || '(no subject)'}"${card.conversation.last_message_at ? `, ${spokenDate(card.conversation.last_message_at)}` : ''}.` : '',
        card.description ?? '',
        card.reasoning ? `Why: ${card.reasoning}` : '',
        card.error_log ? `Stopped: ${card.error_log}` : '',
        card.changed_since?.length ? `Since this was written (check it's still to do): ${card.changed_since.map(c => c.line).join('; ')}` : '',
        ...(stepLines.length ? ['', ...stepLines] : ['No steps suggested.']),
      ].filter(Boolean).join('\n'),
      data: { ...cardData(card), reasoning: card.reasoning, steps: card.steps.map(s => ({ step_id: s.id, tool: s.tool, summary: s.summary, args: s.args, edited_email: s.draft ? { to: s.draft.to, cc: s.draft.cc, subject: s.draft.subject } : null, status: s.status ?? 'to do', result: s.result ?? null })) },
    }
  },
}

export const confirmActionCard: McpTool = {
  name: 'confirm_action_card',
  title: 'Do action card steps',
  description: [
    'Does an action card\'s steps — the dashboard\'s "Do steps" button. Steps run in order as the user (each with its own permission; some may go for approval instead), and the first failure stops the rest.',
    'step_ids picks which steps (default: every step not done yet). changes edits a step first: for an email to, cc, bcc, subject, body (plain text) or send_at (Perth time); for a note, note; for filing, job_number or filing.',
    'ONLY call after reading the steps back — for an email, who it goes to and what it says — and getting a clear yes.',
    'If the job has moved on since the card was written (a report sent another way, a note), it stops and says what happened: tell the user, and only if they say it\'s still to do, call again with still_do true.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      card_id: { type: 'string', description: 'card_id from list_action_cards.' },
      step_ids: { type: 'array', items: { type: 'string' }, description: 'step_id values to do (default: all not done yet).' },
      changes: {
        type: 'array',
        description: 'Edits to steps before they run.',
        items: {
          type: 'object',
          properties: {
            step_id: { type: 'string' },
            ...Object.fromEntries(CHANGE_FIELDS.map(f => [f, { type: 'string' }])),
          },
          required: ['step_id'],
          additionalProperties: false,
        },
      },
      still_do: { type: 'boolean', description: 'true only after the user heard what has happened on the job since the card was written and said to go ahead anyway.' },
      comment: { type: 'string', description: 'Anything the user says about this card — why it was right or wrong, how they work, what to do next time — in their words, in full. IRC learns from it (read back the takeaways it returns).' },
    },
    required: ['card_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    const card = await findCard({ card_id: args.card_id }, ctx)
    if (isResult(card)) return card
    if (!card.steps.length) return { text: 'This card has no steps to do — use clear_action_card once it\'s dealt with.', isError: true }
    const ids = Array.isArray(args.step_ids) && args.step_ids.length
      ? args.step_ids.map(str)
      : card.steps.filter(s => s.status !== 'done' && s.status !== 'skipped').map(s => s.id)
    const unknown = ids.filter(id => !card.steps.some(s => s.id === id))
    if (unknown.length) return { text: 'Some of those steps aren\'t on this card — use read_action_card for the step ids.', isError: true }
    const changes = new Map<string, Record<string, unknown>>()
    for (const c of Array.isArray(args.changes) ? args.changes : []) {
      if (!c || typeof c !== 'object') continue
      const { step_id, ...fields } = c as Record<string, unknown>
      if (typeof step_id === 'string') changes.set(step_id, Object.fromEntries(Object.entries(fields).filter(([k, v]) => (CHANGE_FIELDS as readonly string[]).includes(k) && typeof v === 'string')))
    }
    const choices: StepChoice[] = ids.map(id => ({ id, args: changes.get(id) }))
    try {
      const done = await confirmCard(ctx.tenantId, ctx.userId, card.id, choices, { db: db(ctx), via: ctx.via === 'chat' ? 'chat' : 'voice', voiceKeyId: ctx.voiceKeyId, stillDo: args.still_do === true })
      const ran = done.steps.filter(s => ids.includes(s.id))
      const lines = ran.map(s => `- ${s.summary}: ${s.status === 'done' ? 'done' : s.status === 'waiting' ? 'sent for approval' : s.status === 'failed' ? `failed — ${s.result ?? 'no reason given'}` : 'not run'}`)
      const learned = done.status !== 'failed' ? spokenTakeaways(await teachFromCard(db(ctx), ctx.tenantId, ctx.userId, done.id, str(args.comment))) : ''
      // With job plans on, the job's card is redone straight away from what was just done (§26.2)
      const next = done.status !== 'failed' && done.job_id ? await whatsNext(ctx, done, 'done') : ''
      return {
        text: [done.status === 'failed' ? `Stopped: ${done.error_log}` : `${done.outcome}.`, ...lines, ...(learned ? [learned] : []), ...(next ? [next] : [])].join('\n'),
        data: { card_id: done.id, status: done.status, outcome: done.outcome, steps: ran.map(s => ({ step_id: s.id, summary: s.summary, status: s.status, result: s.result ?? null })) },
        isError: done.status === 'failed',
      }
    } catch (err) {
      if (err instanceof CardError && err.code === 'changed_since') {
        return {
          text: `Not done yet — ${err.message} Tell the user what happened; if it's still to do, call again with still_do true, or skip the card if it's dealt with.`,
          data: { card_id: card.id, changed_since: err.changes ?? [] },
          isError: true,
        }
      }
      if (err instanceof CardError) return { text: err.message, isError: true }
      throw err
    }
  },
}

/** What's next on a job once a card on it is done or cleared, when job plans are on (§26); '' otherwise. As the app's Do and Clear */
async function whatsNext(ctx: Parameters<McpTool['run']>[1], card: ActionCard, how: 'done' | 'cleared', reason?: string): Promise<string> {
  const { nextAfterCard } = await import('@/lib/plans/run')
  const out = await nextAfterCard(db(ctx), ctx.tenantId, card, how, { reason })
  if (!out) return ''
  const { nextOnJob } = await import('@/lib/mcp/tools/plans')
  return nextOnJob(out.card, out.result.job || 'this job')
}

export const skipActionCard: McpTool = {
  name: 'clear_action_card',
  title: 'Clear action card',
  description: [
    'Clears a card — takes it off the to-do list (its star comes off) because there\'s nothing more to do. It moves to Done. Only when the user says to clear it ("clear", "that\'s done", "get rid of it", "close it"): "skip", "next" or "move on" mean go to the next card and leave this one where it is — never call this for those.',
    'With job cards on, IRC then looks at what\'s next on the job and says it — read it out.',
    'Confirm which card first. reason, if they say (if they don\'t, ask "done, not needed, or later?" — later is set_follow_up with this card_id for the day they say, not a clear): done_elsewhere (they dealt with it another way — doesn\'t count against the AI), not_needed (it doesn\'t need doing — if the job still can\'t move on without it, IRC raises it again in two weeks), wrong (the AI got it wrong). Pass on what the user says about why as comment — it\'s how IRC learns; read back the takeaways it returns.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      card_id: { type: 'string', description: 'card_id from list_action_cards.' },
      reason: { type: 'string', enum: ['done_elsewhere', 'not_needed', 'wrong'], description: 'Why, if the user says.' },
      comment: { type: 'string', description: 'Anything the user says about this card — why it was right or wrong, how they work, what to do next time — in their words, in full. IRC learns from it (read back the takeaways it returns).' },
    },
    required: ['card_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    const card = await findCard({ card_id: args.card_id }, ctx)
    if (isResult(card)) return card
    const reason = isSkipReason(args.reason) ? args.reason : undefined
    if (!(await skipCard(db(ctx), ctx.tenantId, card.id, ctx.userId, reason))) return { text: `That card is ${STATE[card.status] ?? card.status} — it can't be cleared now.`, isError: true }
    const learned = spokenTakeaways(await teachFromCard(db(ctx), ctx.tenantId, ctx.userId, card.id, str(args.comment)))
    // Cleared isn't finished: what's next on the job (§26)
    const next = card.job_id ? await whatsNext(ctx, card, 'cleared', reason) : ''
    return { text: [`Cleared "${card.title}".`, learned, next].filter(Boolean).join('\n'), data: { card_id: card.id, status: 'skipped' } }
  },
}

export const undoAutoActionCard: McpTool = {
  name: 'undo_auto_card',
  title: 'Undo what IRC did by itself',
  description: [
    'Undoes an action card IRC ran by itself (auto-confirmed) that it shouldn\'t have — "undo that", "that shouldn\'t have gone", "stop that email". Only for cards IRC did by itself: the briefing lists them, and list_action_cards with view done shows them ("Auto-confirmed: …").',
    'Any email from it still held (they wait 15 minutes) is stopped and stays in Drafts; what already happened is read back, not reversed. The card counts as wrong, and IRC goes back to asking first for that kind of card or step until it earns it again.',
    'Confirm which card first and read back what will happen. reason: why, in the user\'s words, if they say — IRC learns from it.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      card_id: { type: 'string', description: 'card_id from get_briefing or list_action_cards.' },
      reason: { type: 'string', description: 'Why it shouldn\'t have run, in the user\'s words, in full.' },
    },
    required: ['card_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    const card = await findCard({ card_id: args.card_id }, ctx)
    if (isResult(card)) return card
    const { undoAutoCard } = await import('@/lib/actions/undo-auto')
    try {
      const out = await undoAutoCard(db(ctx), ctx.tenantId, ctx.userId, card.id, str(args.reason) || null, { log: false })
      const learned = str(args.reason) ? spokenTakeaways(await teachFromCard(db(ctx), ctx.tenantId, ctx.userId, card.id, str(args.reason))) : ''
      const lines = [
        `Undone "${card.title}".`,
        out.stopped.length ? `Stopped before it went: ${out.stopped.join('; ')} — it's in Drafts.` : null,
        out.alreadyDone.length ? `Already done, so not undone: ${out.alreadyDone.join('; ')}.` : null,
        out.switchedOff.length ? 'IRC will ask first for this kind again.' : null,
        learned || null,
      ].filter(Boolean)
      return { text: lines.join('\n'), data: { card_id: card.id, stopped: out.stopped, already_done: out.alreadyDone, switched_off: out.switchedOff } }
    } catch (err) {
      if (err instanceof CardError) return { text: err.message, isError: true }
      throw err
    }
  },
}

const SET_STATUSES = ['pending', 'done', 'skipped'] as const
// Up to ~10 minutes of talking (debriefed into takeaways, §24.8)
const MAX_REDO = MAX_SAID

export const updateActionCard: McpTool = {
  name: 'update_action_card',
  title: 'Edit action card',
  description: [
    'Changes an action card without doing its steps — when its title or steps are wrong or out of date. Any mix of:',
    'title and summary (what the card says); category (its star: invoice, attend_submit, other);',
    'remove_steps (step_ids from read_action_card — not ones already done); change_steps (a step\'s details saved on the card, e.g. an email\'s to, subject or body, a note\'s text; the step\'s other details stay);',
    'add_steps (a step is a call to one of the action tools, as the card\'s AI proposes them — e.g. { tool: "add_job_note", args: { job_number, note } } or { tool: "send_email", args: { mode: "reply", body } }; recorded, not run);',
    'redo_with (tell the AI what to change in your own words — it rewrites the card\'s title, summary and steps from the email and job file, or for a job\'s card the job\'s planner redoes it from the whole job; takes up to a minute or two);',
    'redo_step (the same for one step: { step_id, with } — the AI replaces just that step, or takes it off if asked, and the other steps, edited emails included, stay as they are);',
    'status: done (dealt with another way, steps not run), skipped (cleared, as clear_action_card), or pending (put a done or skipped card back on the list).',
    'Nothing is sent or changed on the job — confirm_action_card does the steps. Read back the change and get a yes first; read_action_card shows the result.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      card_id: { type: 'string', description: 'card_id from list_action_cards.' },
      title: { type: 'string' },
      summary: { type: 'string', description: 'Replaces what the card says about the email.' },
      category: { type: 'string', enum: CATEGORIES.map(c => c.key) },
      remove_steps: { type: 'array', items: { type: 'string' }, description: 'step_ids to take off.' },
      change_steps: {
        type: 'array',
        items: {
          type: 'object',
          properties: { step_id: { type: 'string' }, args: { type: 'object', description: 'The details to change, by the step tool\'s argument names; "" clears one.' } },
          required: ['step_id', 'args'],
          additionalProperties: false,
        },
      },
      add_steps: {
        type: 'array',
        maxItems: 5,
        items: {
          type: 'object',
          properties: { tool: { type: 'string', description: 'An action tool name, e.g. send_email, add_job_note, file_conversation, send_work_order.' }, args: { type: 'object' } },
          required: ['tool', 'args'],
          additionalProperties: false,
        },
      },
      redo_with: { type: 'string', description: 'What the AI should do instead, e.g. "they want a quote, not a report — reply asking for access times".' },
      redo_step: {
        type: 'object',
        description: 'Have the AI change one step from what the user says, e.g. { step_id, with: "make the email to Linda shorter" }.',
        properties: { step_id: { type: 'string', description: 'step_id from read_action_card.' }, with: { type: 'string', description: 'What that step should do instead.' } },
        required: ['step_id', 'with'],
        additionalProperties: false,
      },
      status: { type: 'string', enum: [...SET_STATUSES] },
    },
    required: ['card_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    const found = await findCard({ card_id: args.card_id }, ctx)
    if (isResult(found)) return found
    const opts = { db: db(ctx) }
    const done: string[] = []
    let learned = ''
    let card: ActionCard = found
    const objs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [])
    const removes = Array.isArray(args.remove_steps) ? args.remove_steps.map(str).filter(Boolean) : []
    const changes = objs(args.change_steps)
    const adds = objs(args.add_steps)
    const redo = str(args.redo_with).slice(0, MAX_REDO)
    const one = args.redo_step && typeof args.redo_step === 'object' ? args.redo_step as Record<string, unknown> : null
    const redoStep = one ? { stepId: str(one.step_id), with: str(one.with).slice(0, MAX_REDO) } : null
    if (redoStep && (!redoStep.stepId || !redoStep.with)) return { text: 'redo_step needs the step_id and what that step should do instead.', isError: true }
    const status = SET_STATUSES.find(x => x === args.status)
    const title = typeof args.title === 'string' ? args.title : undefined
    const summary = typeof args.summary === 'string' ? args.summary : undefined
    const category = isCategory(args.category) ? args.category : null
    if (!title && summary === undefined && !category && !removes.length && !changes.length && !adds.length && !redo && !redoStep && !status) {
      return { text: 'What should change on the card — its title, steps, star or status?', isError: true }
    }
    if (redo && (removes.length || changes.length || adds.length || redoStep)) {
      return { text: 'redo_with rewrites every step — give it on its own, or edit the steps instead.', isError: true }
    }

    try {
      // Back on the list first, so its steps can then change
      if (status === 'pending') {
        card = await reopenCard(db(ctx), ctx.tenantId, card.id, ctx.userId)
        done.push('put it back on the list')
      }
      if (redo) {
        if (!process.env.ANTHROPIC_API_KEY) return { text: 'The AI isn\'t set up (no API key), so it can\'t redo the card.', isError: true }
        learned = spokenTakeaways(await teachFromCard(db(ctx), ctx.tenantId, ctx.userId, card.id, redo, { recordEvent: false }))
        const remade = await resuggestCard(db(ctx), ctx.tenantId, { cardId: card.id }, redo, ctx.userId)
        if (!remade) return { text: 'The card couldn\'t be remade — try again in the app.', isError: true }
        card = remade
        done.push(remade.status === 'failed' ? `tried to redo it, but the AI stopped: ${remade.error_log ?? 'no reason given'}` : 'had the AI redo it')
      }
      if (redoStep) {
        if (!process.env.ANTHROPIC_API_KEY) return { text: 'The AI isn\'t set up (no API key), so it can\'t change the step.', isError: true }
        const name = card.steps.find(s => s.id === redoStep.stepId)?.summary
        card = await resuggestStep(db(ctx), ctx.tenantId, card.id, redoStep.stepId, redoStep.with, ctx.userId)
        done.push(`had the AI change ${name ? `"${name}"` : 'that step'}`)
      }
      if (removes.length) {
        const names = removes.map(id => card.steps.find(s => s.id === id)?.summary).filter(Boolean)
        card = await removeSteps(ctx.tenantId, card.id, removes, opts)
        done.push(`removed ${names.length === 1 ? `"${names[0]}"` : `${removes.length} steps`}`)
      }
      for (const c of changes) {
        const stepArgs = c.args && typeof c.args === 'object' && !Array.isArray(c.args) ? c.args as Record<string, unknown> : {}
        card = await saveStepEdits(ctx.tenantId, card.id, str(c.step_id), stepArgs, opts)
        done.push(`changed "${card.steps.find(s => s.id === str(c.step_id))?.summary ?? 'a step'}"`)
      }
      for (const a of adds) {
        const stepArgs = a.args && typeof a.args === 'object' && !Array.isArray(a.args) ? a.args as Record<string, unknown> : {}
        card = await addStep(ctx.tenantId, card.id, str(a.tool), stepArgs, opts)
        done.push(`added "${card.steps.at(-1)?.summary}"`)
      }
      if (title || summary !== undefined) {
        card = await updateCardText(db(ctx), ctx.tenantId, card.id, { title, description: summary })
        done.push(title ? `retitled it "${card.title}"` : 'changed its summary')
      }
      if (category) {
        if (!(await setCardCategory(db(ctx), ctx.tenantId, card.id, category, ctx.userId))) return { text: `That card is ${STATE[card.status] ?? card.status} — its star can't change now.`, isError: true }
        done.push(`starred it ${categoryLabel(category)}`)
      }
      if (status === 'done' || status === 'skipped') {
        const ok = status === 'done' ? await markCardDone(db(ctx), ctx.tenantId, card.id, ctx.userId) : await skipCard(db(ctx), ctx.tenantId, card.id, ctx.userId)
        if (!ok) return { text: `That card is ${STATE[card.status] ?? card.status} — it can't be marked ${status} now.${done.length ? ` Already ${done.join(', ')}.` : ''}`, isError: true }
        done.push(status === 'done' ? 'marked it done' : 'skipped it')
      }
    } catch (err) {
      if (!(err instanceof CardError)) throw err
      return { text: `${err.message}.${done.length ? ` Before that: ${done.join(', ')}.` : ''}`.replace('..', '.'), isError: true }
    }

    const after = (await withContext(db(ctx), ctx.tenantId, [(await getCard(db(ctx), ctx.tenantId, card.id)) ?? card]))[0]
    return {
      text: `"${found.title}": ${done.join(', ')}.\nNow: ${cardLine(after, 0).replace(/^1\. /, '')}${learned ? `\n${learned}` : ''}`,
      data: cardData(after),
    }
  },
}

const THREAD_ID_RE = /^[0-9a-f]+$/i
const MAX_STAR = 25

export const starEmail: McpTool = {
  name: 'star_email',
  title: 'Star email',
  description: [
    'Stars conversations from list_mailbox — puts them on the to-do list (the action cards) under a star — or changes their star, or takes it off, as the star button on the Mail page does.',
    'star: invoice (Invoices to pay), attend_submit (Attend and Submit — a site to attend, or a report or quote to submit), other (Everything else), or none to take the star off (it comes off the list).',
    'A star the user sets stays until they take it off, even after a reply. A newly starred email gets a card the AI fills in with a summary and suggested steps.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      conversation_ids: { type: 'array', items: { type: 'string' }, description: 'conversation_id values from list_mailbox.' },
      star: { type: 'string', enum: [...CATEGORIES.map(c => c.key), 'none'] },
    },
    required: ['conversation_ids', 'star'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    const star = args.star === 'none' ? null : isCategory(args.star) ? args.star : undefined
    if (star === undefined) return { text: 'Which star? invoice, attend_submit, other, or none to take it off.', isError: true }
    const ids = Array.isArray(args.conversation_ids)
      ? [...new Set(args.conversation_ids.map(str).filter(id => THREAD_ID_RE.test(id)))]
      : []
    if (!ids.length) return { text: 'Which conversations? Use list_mailbox for their ids.', isError: true }
    if (ids.length > MAX_STAR) return { text: `At most ${MAX_STAR} at a time.`, isError: true }

    const before = await cardsForThreads(db(ctx), ctx.tenantId, ids)
    const results = []
    for (const id of ids) {
      if (!star && !before[id]) continue
      const out = await starThread(db(ctx), ctx.tenantId, id, star, ctx.userId)
      results.push({ conversation_id: id, title: out?.title ?? before[id]?.title ?? null, star: out?.category ?? null })
    }
    const n = results.length
    const what = (k: number) => `${k} email${k === 1 ? '' : 's'}`
    if (!star) {
      return {
        text: n ? `Took the star off ${what(n)}.` : 'None of those were starred.',
        data: { unstarred: results.map(r => r.conversation_id) },
      }
    }
    return {
      text: `Starred ${what(n)} as ${categoryLabel(star)}${n === 1 && results[0].title ? ` ("${results[0].title}")` : ''}.`,
      data: { star, starred: results },
    }
  },
}
