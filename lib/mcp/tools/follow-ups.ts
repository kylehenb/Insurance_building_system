import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { CardError, getCard, listCards, withContext, type CardWithContext } from '@/lib/actions/cards'
import { cancelFollowUp, createFollowUp, parseFollowUpWhen, spokenDue, updateFollowUp } from '@/lib/actions/followups'
import { listWaits, sentOn, waitLine } from '@/lib/actions/waits'
import { isToolResult, jobFromArgs } from '@/lib/mcp/tools/excess'

// Follow-ups by voice and chat — the Remind me button's own functions
// (lib/actions/followups.ts): set one ("remind me in a week to chase the
// roofer on IRC1042"), list what's coming up, move or cancel one. When it's
// due it comes onto the action cards with the chase drafted; nothing is sent
// by itself. Action cards also suggest set_follow_up as a step. What the
// office is waiting on — follow-ups IRC set from emails that asked someone
// for something (lib/actions/waiting-on.ts) — is list_waiting_on; they move
// and cancel like any follow-up. add_todo adds one of the office's own
// to-dos (someone rang, an idea) — the + To-do button's function.

const MAX_LIST = 25
const ID_RE = /^[0-9a-f-]{36}$/i
const THREAD_ID_RE = /^[0-9a-f]+$/i

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const db = (ctx: McpContext) => ctx.supabase as unknown as SupabaseClient

const WHEN = 'When: a number of days ("7"), "2 weeks", "1 month", or a Perth date "2026-11-02" (it comes onto the list at 8am that day), or date and time "2026-11-02T14:00".'

function line(c: CardWithContext): string {
  const f = c.follow_up
  return `${c.due_at ? spokenDue(c.due_at) : 'no date'}: ${f?.note ?? c.title}${f?.who ? ` (with ${f.who})` : ''}${c.job ? ` — ${c.job.job_number}` : ''}`
}

const data = (c: CardWithContext) => ({
  follow_up_id: c.id, due: c.due_at, note: c.follow_up?.note ?? null, who: c.follow_up?.who ?? null, job_number: c.job?.job_number ?? null,
})

export const setFollowUp: McpTool = {
  name: 'set_follow_up',
  title: 'Set follow-up',
  description: [
    'Reminds the office to follow something up later — "remind me in a week to chase Ace Roofing for the quote on IRC1042".',
    'On the day it comes onto the action cards, where the AI checks whether it\'s still needed and drafts the chase (an email to the trade, a note) for the user to confirm. Nothing is sent by itself.',
    `${WHEN} note says what to follow up, in the user's words; who is the person or trade, if any.`,
    '"Later" on an action card: give its card_id, and the card comes off the list until that day.',
    'Read back the date and what it\'s for, and get a yes first.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      note: { type: 'string', description: 'What to follow up, e.g. "Chase the roof quote — they said Friday".' },
      when: { type: 'string', description: 'Days ("7"), "2 weeks", "1 month", or a Perth date "2026-11-02" / date and time.' },
      who: { type: 'string', description: 'Who to follow up with, e.g. "Ace Roofing", "the insured", "Jo at Allianz".' },
      job_number: { type: 'string', description: 'The job it\'s about, e.g. IRC1001.' },
      card_id: { type: 'string', description: 'The action card being put off, from get_briefing or list_action_cards: it comes off the list until then.' },
      conversation_id: { type: 'string', description: 'The email conversation it\'s about, if any — the AI reads it again on the day.' },
    },
    required: ['note', 'when'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    const dueAt = parseFollowUpWhen(args.when)
    if (!dueAt) return { text: `When should it be? ${WHEN}`, isError: true }
    let job: { id: string; job_number: string } | null = null
    if (str(args.job_number)) {
      const found = await jobFromArgs(args, ctx)
      if (isToolResult(found)) return found
      job = found
    }
    const cardId = str(args.card_id)
    const from = ID_RE.test(cardId) ? await getCard(db(ctx), ctx.tenantId, cardId) : null
    if (cardId && !from) return { text: 'I can\'t find that card — use list_action_cards for its card_id.', isError: true }
    const jobId = job?.id ?? from?.job_id ?? null
    const threadId = THREAD_ID_RE.test(str(args.conversation_id)) ? str(args.conversation_id) : null
    try {
      const card = await createFollowUp(db(ctx), ctx.tenantId, ctx.userId || null, { jobId, note: str(args.note), who: str(args.who) || null, dueAt, threadId, ...(from ? { fromCardId: from.id, clearCard: true } : {}) })
      return {
        text: `Follow-up set for ${spokenDue(dueAt)}${job ? ` on ${job.job_number}` : ''}: ${card.follow_up?.note}. ${from ? `"${from.title}" is off the list until then.` : 'It\'ll come onto the action cards then.'}`,
        data: { follow_up_id: card.id, due: card.due_at, job_number: job?.job_number ?? null },
      }
    } catch (err) {
      if (err instanceof CardError) return { text: err.message, isError: true }
      throw err
    }
  },
}

export const addTodo: McpTool = {
  name: 'add_todo',
  title: 'Add a to-do',
  description: [
    'Adds something to the user\'s action cards that didn\'t come from an email — "add a to-do to call Brett about the excess on IRC1052", "someone rang, remind me Thursday to book the plumber", "put on my list: order the tiles". It goes on the list now, or comes onto it on the day given, in the user\'s own words.',
    'mode remind (the default): just the reminder, as said. mode do: when it comes up, IRC drafts the steps that do it (the email, work order or documents) for the user to check — use it when they ask for something to be done, not just remembered. Nothing is sent by itself, and it stays until they clear it.',
    `when: leave out (or "now") for now; otherwise ${WHEN.replace(/^When: /, '')} Read back what, when and which job, and get a yes first.`,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      note: { type: 'string', description: 'The to-do in the user\'s words, e.g. "Ring Brett about the excess — he said after 3".' },
      when: { type: 'string', description: 'Leave out or "now"; or days ("3"), "1 week", a Perth date "2026-11-12" (8am) or date and time "2026-11-12T15:00".' },
      mode: { type: 'string', enum: ['remind', 'do'], description: 'remind (default): just put it on the list. do: IRC drafts the steps that do it.' },
      job_number: { type: 'string', description: 'The job it\'s about, if any, e.g. IRC1052.' },
      who: { type: 'string', description: 'Who it involves, if anyone, e.g. "Brett", "Ace Roofing".' },
      urgent: { type: 'boolean', description: 'true if the user says it\'s urgent: it goes to the top.' },
    },
    required: ['note'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    const when = str(args.when)
    const now = !when || /^(now|today|asap|straight away|right now)$/i.test(when)
    const dueAt = now ? '' : parseFollowUpWhen(args.when)
    if (dueAt === null) return { text: `When should it be? Leave it out for now, or ${WHEN.replace(/^When: /, '')}`, isError: true }
    let job: { id: string; job_number: string } | null = null
    if (str(args.job_number)) {
      const found = await jobFromArgs(args, ctx)
      if (isToolResult(found)) return found
      job = found
    }
    const mode = args.mode === 'do' ? 'do' : 'remind'
    try {
      const card = await createFollowUp(db(ctx), ctx.tenantId, ctx.userId || null, {
        jobId: job?.id ?? null, note: str(args.note), who: str(args.who) || null, dueAt, todo: { mode }, urgent: args.urgent === true,
      })
      const on = job ? ` on ${job.job_number}` : ''
      const what = card.follow_up?.note ?? card.title
      const text = card.status === 'scheduled'
        ? `To-do added${on} for ${spokenDue(card.due_at!)}: ${what}.${mode === 'do' ? ' IRC will draft the steps then.' : ''}`
        : `To-do on your action cards now${on}: ${what}.${mode === 'do' ? ' IRC is drafting the steps.' : ''}`
      return { text, data: { card_id: card.id, due: card.status === 'scheduled' ? card.due_at : null, mode, job_number: job?.job_number ?? null } }
    } catch (err) {
      if (err instanceof CardError) return { text: err.message, isError: true }
      throw err
    }
  },
}

export const listFollowUps: McpTool = {
  name: 'list_follow_ups',
  title: 'List follow-ups',
  description: 'The follow-ups waiting for their date (soonest first), optionally for one job: when, what, who — the ones the office set and the waiting-on ones IRC set from emails that asked for something. Once due they\'re on the action cards instead (list_action_cards). For "what am I waiting on?" use list_waiting_on.',
  inputSchema: {
    type: 'object',
    properties: { job_number: { type: 'string', description: 'Only this job\'s follow-ups.' } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  permission: 'mail.view',

  async run(args, ctx): Promise<McpToolResult> {
    let jobId: string | null = null
    if (str(args.job_number)) {
      const job = await jobFromArgs(args, ctx)
      if (isToolResult(job)) return job
      jobId = job.id
    }
    const cards = await withContext(db(ctx), ctx.tenantId, await listCards(db(ctx), ctx.tenantId, 'upcoming', { limit: MAX_LIST, jobId }))
    if (!cards.length) return { text: jobId ? 'No follow-ups set on that job.' : 'No follow-ups coming up.', data: { follow_ups: [] } }
    return {
      text: [`${cards.length} follow-up${cards.length === 1 ? '' : 's'} coming up:`, ...cards.map((c, i) => `${i + 1}. ${line(c)}`)].join('\n'),
      data: { follow_ups: cards.map(data) },
    }
  },
}

export const changeFollowUp: McpTool = {
  name: 'change_follow_up',
  title: 'Change follow-up',
  description: [
    'Moves a follow-up from list_follow_ups or list_waiting_on to another date ("chase the electrician in a week instead", "sooner — tomorrow"), changes what it says, or cancels it (cancel: true — e.g. they rang with the answer).',
    'A waiting-on chase that\'s moved or cancelled teaches IRC when to chase that person or that kind of ask next time.',
    `${WHEN} Read back the change and get a yes first.`,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      follow_up_id: { type: 'string', description: 'follow_up_id from list_follow_ups.' },
      when: { type: 'string' },
      note: { type: 'string' },
      who: { type: 'string' },
      cancel: { type: 'boolean', description: 'Cancel it instead.' },
    },
    required: ['follow_up_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    const id = str(args.follow_up_id)
    if (!ID_RE.test(id)) return { text: 'Which follow-up? Use list_follow_ups for its id.', isError: true }
    if (args.cancel === true) {
      return (await cancelFollowUp(db(ctx), ctx.tenantId, id, ctx.userId))
        ? { text: 'Follow-up cancelled.' }
        : { text: 'That follow-up isn\'t waiting any more — it may already be on the action cards.', isError: true }
    }
    const changes: { dueAt?: string; note?: string; who?: string | null } = {}
    if (args.when !== undefined) {
      const dueAt = parseFollowUpWhen(args.when)
      if (!dueAt) return { text: `When should it be? ${WHEN}`, isError: true }
      changes.dueAt = dueAt
    }
    if (typeof args.note === 'string') changes.note = args.note
    if (typeof args.who === 'string') changes.who = args.who
    try {
      const card = (await withContext(db(ctx), ctx.tenantId, [await updateFollowUp(db(ctx), ctx.tenantId, id, changes, ctx.userId || null)]))[0]
      return { text: `Follow-up now ${line(card)}.`, data: data(card) }
    } catch (err) {
      if (err instanceof CardError) return { text: err.message, isError: true }
      throw err
    }
  },
}

export const listWaitingOn: McpTool = {
  name: 'list_waiting_on',
  title: 'What I\'m waiting on',
  description: [
    'What the user is waiting on from other people — "what am I waiting on?", "has the electrician got back to me?". Every email the office sends is read, and when it asks someone for something (photos, a quote, a booking, an approval) IRC sets a follow-up for whoever sent it; a reply closes it, and if none comes the chase comes onto the action cards.',
    'Each one: who, what was asked, when it was asked, when it will be chased (or that the chase is on the action cards now) and who else is waiting on it.',
    'Just the user\'s own unless everyone is true (the whole office); optionally one job, or one person or trade (name or email, partly is fine).',
    'Move or cancel one with change_follow_up (follow_up_id).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      everyone: { type: 'boolean', description: 'The whole office\'s, not just the user\'s.' },
      job_number: { type: 'string', description: 'Only this job, e.g. IRC1001.' },
      person: { type: 'string', description: 'Only waits on this person or trade, e.g. "Sparky Bros", "jo@allianz.com.au".' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  permission: 'mail.view',

  async run(args, ctx): Promise<McpToolResult> {
    let jobId: string | null = null
    if (str(args.job_number)) {
      const job = await jobFromArgs(args, ctx)
      if (isToolResult(job)) return job
      jobId = job.id
    }
    const everyone = args.everyone === true || !ctx.userId
    const person = str(args.person).toLowerCase()
    const waits = (await listWaits(db(ctx), ctx.tenantId, { userId: everyone ? null : ctx.userId, jobId, limit: 200 }))
      .filter(c => !person || [c.follow_up?.waiting?.name, c.follow_up?.waiting?.email].some(v => v?.toLowerCase().includes(person)))
      .slice(0, MAX_LIST)
    if (!waits.length) {
      const whose = everyone ? 'The office isn\'t' : 'You\'re not'
      return { text: `${whose} waiting on ${person ? `"${str(args.person)}"` : 'anyone'}${jobId ? ' on that job' : ''}.${everyone ? '' : ' (Say "everyone" for the whole office.)'}`, data: { waiting_on: [] } }
    }
    const cards = await withContext(db(ctx), ctx.tenantId, waits)
    const ids = [...new Set(waits.map(c => c.follow_up?.created_by).filter((id): id is string => !!id))]
    const { data: users } = everyone && ids.length ? await db(ctx).from('users').select('id, name').in('id', ids) : { data: [] }
    const names = new Map(((users as { id: string; name: string }[] | null) ?? []).map(u => [u.id, u.name]))
    const lines = cards.map((c, i) => {
      const w = c.follow_up!.waiting!
      const chase = c.status === 'scheduled' ? `chase ${c.due_at ? spokenDue(c.due_at) : 'soon'}` : 'the chase is on the action cards now'
      const forWho = everyone ? ` — for ${names.get(c.follow_up?.created_by ?? '') ?? 'the office'}` : ''
      return `${i + 1}. ${w.name} — ${w.asked}${c.job ? `, ${c.job.job_number}` : ''} (asked ${sentOn(w.sent_at)}; ${chase})${w.on_behalf_of ? `. ${w.on_behalf_of}` : ''}${forWho}`
    })
    return {
      text: [`${everyone ? 'The office is' : 'You\'re'} waiting on ${cards.length} thing${cards.length === 1 ? '' : 's'}:`, ...lines].join('\n'),
      data: {
        waiting_on: cards.map(c => ({
          follow_up_id: c.id,
          who: c.follow_up!.waiting!.name,
          email: c.follow_up!.waiting!.email,
          asked_for: c.follow_up!.waiting!.asked,
          asked_on: c.follow_up!.waiting!.sent_at,
          chase: c.status === 'scheduled' ? c.due_at : 'on the action cards',
          why_then: c.follow_up!.waiting!.reason,
          waiting_on_us: c.follow_up!.waiting!.on_behalf_of,
          job_number: c.job?.job_number ?? null,
          summary: waitLine(c),
          ...(everyone ? { for: names.get(c.follow_up?.created_by ?? '') ?? null } : {}),
        })),
      },
    }
  },
}
