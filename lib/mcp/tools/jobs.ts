import type { SupabaseClient as RawClient } from '@supabase/supabase-js'
import { jobAppointments, spokenEventTime } from '@/lib/calendar/sync'
import { describePhase } from '@/lib/jobs/phase'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { findWorkOrders, spokenDate } from '@/lib/mcp/tools/work-orders'
import { describeExcess, isToolResult, jobFromArgs } from '@/lib/mcp/tools/excess'
import { listJobDocumentsTool } from '@/lib/mcp/tools/documents'
import { listJobEmails } from '@/lib/mcp/tools/emails'
import { describeRequest } from '@/lib/mcp/tools/signing'
import { loadExcessContext } from '@/lib/excess/server'
import { listSigningRequestsForJob } from '@/lib/signing/service'
import { JobNoteError, addJobNote as saveJobNote, listJobNotes } from '@/lib/communications/notes'
import { searchJobs, type JobMatch } from '@/lib/jobs/search'
import { jobLedger } from '@/lib/communications/ledger'
import { describeContact, jobContacts } from '@/lib/jobs/details'
import { fieldAppLink } from '@/lib/inspections/booking'

// Finding a job, a job at a glance, and adding a note to it. The summary is assembled from
// the job's phase and next step (lib/jobs/phase.ts), the dashboard's pending actions,
// and the other connector tools' views of work orders, documents, signing,
// excess and email — so it says what those say.

const NOTES_SHOWN_CHARS = 600
const RECENT_NOTES = 5
const RECENT_EVENTS = 8
const HISTORY_DEFAULT = 30
/** Enough for a whole job's history: the job's planner reads all of it (lib/plans/planner.ts) */
const HISTORY_MAX = 300
const FULL_MAX = 25

type Section = { title: string; text: string }

/** One section of the summary; a failure in one doesn't stop the rest. */
async function section(title: string, load: () => Promise<string | null>): Promise<Section | null> {
  try {
    const text = await load()
    return text ? { title, text } : null
  } catch (err) {
    console.error(`[mcp] job summary section "${title}" failed:`, err)
    return { title, text: '(couldn\'t load this part)' }
  }
}

/** A tool's text without its first line (the job heading every tool repeats). */
const body = (text: string) => text.split('\n').slice(1).join('\n').trim()

export const getJobSummary: McpTool = {
  name: 'get_job_summary',
  title: 'Job summary',
  description: [
    'Everything about a job at a glance: who and where, the field app link for its open inspection, its phase (Awaiting attendance, Report & quote, Awaiting decision, Awaiting signature, In repair, Invoicing or Closed) and next step, pending actions from the dashboard, appointments in the calendar, work orders, quotes/reports/invoices,',
    'signing, excess, the latest emails, the job notes and what happened lately (sends, changes, payments — get_job_history has it all). Use it for "what\'s happening on IRC…" and summarise it for the user — lead with the stage, the next step and anything waiting on them.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { job_number: { type: 'string', description: 'Job number, e.g. IRC1001.' } },
    required: ['job_number'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const job = await jobFromArgs(args, ctx)
    if (isToolResult(job)) return job
    const jobArgs = { job_number: job.job_number }

    const { data: full, error } = await ctx.supabase
      .from('jobs').select('insured_name, insured_phone, insured_email, contacts, insurer, claim_number, loss_type, created_at, notes')
      .eq('tenant_id', ctx.tenantId).eq('id', job.id).maybeSingle()
    if (error) throw error

    const sections = (await Promise.all([
      section('Phase', async () => {
        // phase* aren't in database.types.ts yet
        const { data: p } = await (ctx.supabase as unknown as RawClient).from('jobs')
          .select('phase, phase_step, closed_reason, override_stage, phase_since, review_note').eq('id', job.id).maybeSingle()
        const ph = p as { phase: string | null; phase_step: string | null; closed_reason: string | null; override_stage: string | null; phase_since: string | null; review_note: string | null } | null
        if (!ph?.phase) return 'Not worked out yet.'
        return [
          `${describePhase(ph)}${ph.phase_since ? ` (since ${spokenDate(ph.phase_since)})` : ''}.`,
          ph.review_note ? `This morning's review: ${ph.review_note}` : null,
        ].filter(Boolean).join(' ')
      }),
      section('Contacts', async () => full ? jobContacts(full).map(c => `- ${c.slot}: ${describeContact(c)}`).join('\n') : null),
      section('Waiting on you', async () => {
        const { data } = await ctx.supabase
          .from('action_queue').select('title, description, priority')
          .eq('tenant_id', ctx.tenantId).eq('job_id', job.id).eq('status', 'pending')
          .order('priority', { ascending: true })
        return data?.length ? data.map(a => `- ${a.title}${a.description ? ` (${a.description})` : ''}`).join('\n') : null
      }),
      section('Work orders', async () => body((await findWorkOrders.run(jobArgs, ctx)).text) || 'None.'),
      section('Documents', async () => body((await listJobDocumentsTool.run(jobArgs, ctx)).text)),
      section('Signing', async () => {
        const requests = await listSigningRequestsForJob({ tenantId: ctx.tenantId, userId: ctx.userId }, job.id)
        return requests.length ? requests.map(r => `- ${describeRequest(r)}`).join('\n') : 'Nothing sent for signing yet.'
      }),
      section('Excess', async () => describeExcess(await loadExcessContext(ctx.supabase, ctx.tenantId, job.id))),
      section('Latest emails', async () => body((await listJobEmails.run({ ...jobArgs, limit: 3 }, ctx)).text) || 'None yet.'),
      section('Appointments', async () => {
        const day = 86_400_000
        const events = await jobAppointments(ctx.supabase as unknown as RawClient, ctx.tenantId, job.id, { from: new Date(Date.now() - 14 * day), to: new Date(Date.now() + 60 * day) })
        return events.length ? events.map(e => `- ${spokenEventTime(e.start_at)}: ${e.summary ?? '(no title)'}${e.start_at && e.start_at < new Date().toISOString() ? ' (past)' : ''}`).join('\n') : null
      }),
      section('Field app', async () => {
        const { data } = await (ctx.supabase as unknown as RawClient).from('inspections')
          .select('id, inspection_ref, form_submitted_at').eq('tenant_id', ctx.tenantId).eq('job_id', job.id)
          .order('created_at', { ascending: false })
        const open = ((data as { id: string; inspection_ref: string | null; form_submitted_at: string | null }[] | null) ?? []).filter(i => !i.form_submitted_at)
        return open.length ? open.map(i => `- ${i.inspection_ref ? `${i.inspection_ref}: ` : ''}${fieldAppLink(i.id, { insurer: full?.insurer })}`).join('\n') : null
      }),
      section('Recent job notes', async () => {
        const notes = await listJobNotes(ctx.supabase, { tenantId: ctx.tenantId, jobId: job.id, limit: RECENT_NOTES })
        return notes.length
          ? notes.map(n => `- ${n.created_at ? `${spokenDate(n.created_at)}, ` : ''}${n.author ?? 'note'}: ${n.content}`).join('\n')
          : null
      }),
      section('What happened lately', async () => {
        const lines = await jobLedger(ctx.supabase as unknown as RawClient, ctx.tenantId, job.id, { limit: RECENT_EVENTS, kinds: ['event'] })
        return lines.length ? lines.map(l => `- ${spokenDate(l.at)}, ${l.text}`).join('\n') : null
      }),
    ])).filter((s): s is Section => !!s)

    const notes = full?.notes?.trim()
    if (notes) {
      sections.push({
        title: 'Overview notes',
        text: notes.length > NOTES_SHOWN_CHARS ? `…${notes.slice(-NOTES_SHOWN_CHARS)}` : notes,
      })
    }

    const who = [
      full?.insured_name ? `Insured: ${full.insured_name}${full.insured_phone ? ` (${full.insured_phone})` : ''}` : null,
      full?.insurer ? `Insurer: ${full.insurer}${full.claim_number ? `, claim ${full.claim_number}` : ''}` : null,
      full?.loss_type ? `Loss: ${full.loss_type}` : null,
      full?.created_at ? `Lodged ${spokenDate(full.created_at)}` : null,
    ].filter(Boolean).join('. ')

    return {
      text: [
        `${job.job_number}, ${job.property_address ?? 'no address'}.${who ? ` ${who}.` : ''}`,
        ...sections.map(s => `\n${s.title}:\n${s.text}`),
      ].join('\n'),
      data: { job_number: job.job_number, property_address: job.property_address, sections },
    }
  },
}

export const getJobHistory: McpTool = {
  name: 'get_job_history',
  title: 'Job history',
  description: [
    'A job\'s full history, newest first — its ledger, as in the job\'s Comms feed: every email in and out, the job notes, and everything done on it, by people (sends, quotes, invoices, stage changes, follow-ups, approvals) or by itself (phase changes, invoices paid).',
    'Use it for "what\'s happened on IRC…", "when did we send…", "has … been paid", or to check something before acting. Give kinds to narrow it (emails, notes, events).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      job_number: { type: 'string', description: 'Job number, e.g. IRC1001.' },
      limit: { type: 'number', description: `How many entries, newest first (default ${HISTORY_DEFAULT}, up to ${HISTORY_MAX}).` },
      kinds: { type: 'array', items: { type: 'string', enum: ['emails', 'notes', 'events'] }, description: 'Only these kinds. Leave out for everything.' },
      full_emails: { type: 'number', description: `The newest this many emails in full (what each says, without the quoted thread under it) instead of one line each — up to ${FULL_MAX}. For what was actually said.` },
    },
    required: ['job_number'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const job = await jobFromArgs(args, ctx)
    if (isToolResult(job)) return job
    const n = Number(args.limit)
    const limit = Number.isFinite(n) && n > 0 ? Math.min(HISTORY_MAX, Math.round(n)) : HISTORY_DEFAULT
    const KIND = { emails: 'email', notes: 'note', events: 'event' } as const
    const kinds = Array.isArray(args.kinds)
      ? args.kinds.map(k => KIND[k as keyof typeof KIND]).filter(Boolean)
      : undefined
    const f = Number(args.full_emails)
    const fullEmails = Number.isFinite(f) && f > 0 ? Math.min(FULL_MAX, Math.round(f)) : 0
    const lines = await jobLedger(ctx.supabase as unknown as RawClient, ctx.tenantId, job.id, { limit, kinds: kinds?.length ? kinds : undefined, fullEmails })
    if (!lines.length) return { text: `${job.job_number}: nothing recorded yet.`, data: { job_number: job.job_number, entries: [] } }
    return {
      text: [`${job.job_number}, newest first:`, ...lines.map(l => `- ${spokenDate(l.at)}: ${l.text}`)].join('\n'),
      data: { job_number: job.job_number, entries: lines },
    }
  },
}

export const addJobNote: McpTool = {
  name: 'add_job_note',
  title: 'Add job note',
  description: [
    'Adds a note to the job\'s Comms feed (the communications list on the job\'s Overview tab), dated and marked as added by voice (or by the assistant, in the app\'s chat).',
    'Write the note in the user\'s words; read it back and get a yes first.',
    'If the note gives a firm day for a trade on site or an inspection ("painter\'s going Tuesday"), offer to put it on the schedule too (book_trade_visit or book_inspection).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      job_number: { type: 'string', description: 'Job number, e.g. IRC1001.' },
      note: { type: 'string', description: 'The note.' },
    },
    required: ['job_number', 'note'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  permission: 'jobs.notes',

  async run(args, ctx: McpContext): Promise<McpToolResult> {
    const job = await jobFromArgs(args, ctx)
    if (isToolResult(job)) return job
    try {
      const note = await saveJobNote(ctx.supabase, {
        tenantId: ctx.tenantId, userId: ctx.userId, jobId: job.id, note: args.note,
        source: ctx.via === 'chat' ? 'assistant' : 'voice',
      })
      return { text: `Added a note to ${job.job_number}'s comms: "${note.content}"`, data: { job_number: job.job_number, note: note.content, id: note.id } }
    } catch (err) {
      if (err instanceof JobNoteError) return { text: err.message, isError: true }
      throw err
    }
  },
}

const MAX_FOUND = 8

const jobLine = (j: JobMatch) =>
  `- ${j.job_number}: ${j.property_address ?? 'no address'}` +
  `${j.insured_name ? `, ${j.insured_name}` : ''}${j.client_name || j.insurer ? ` (${j.client_name ?? j.insurer}${j.claim_number ? `, claim ${j.claim_number}` : ''})` : j.claim_number ? ` (claim ${j.claim_number})` : ''}` +
  `${j.stage ? ` — ${j.stage}` : ''}.`

export const findJob: McpTool = {
  name: 'find_job',
  title: 'Find job',
  description: [
    'Finds a job from what the user remembers: part of the street name or suburb, the insured\'s or client\'s name, the insurer, the claim number or the job number — e.g. "Leighton Mundaring", "Castle Smith", "claim 0123456".',
    'Every word has to match something on the job. Returns each match\'s job number, address, insured, client, claim number and stage.',
    'Use it whenever the user names a job by address or person instead of its number, then use the job_number with the other tools. If several match, read them out and ask which.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', description: 'Words to match, e.g. "Leighton Rd Mundaring" or "Jones".' } },
    required: ['query'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) return { text: 'What should I look for — a street, suburb, name or claim number?', isError: true }
    const { matches, total } = await searchJobs(ctx.supabase, ctx.tenantId, query, { limit: MAX_FOUND })
    if (!matches.length) return { text: `No job matches "${query}". Try fewer words, or just the street or surname.`, data: { query, jobs: [] } }
    const jobs = matches.map(({ id: _id, created_at: _c, ...j }) => j)
    return {
      text: [
        matches.length === 1 ? `One job matches "${query}":` : `${total} jobs match "${query}"${total > matches.length ? ` — the best ${matches.length}` : ''}:`,
        ...matches.map(jobLine),
      ].join('\n'),
      data: { query, total, jobs },
    }
  },
}
