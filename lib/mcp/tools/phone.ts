import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { jobFromArgs, isToolResult } from '@/lib/mcp/tools/excess'
import { spokenDate } from '@/lib/mcp/tools/work-orders'
import { PhoneError, getConversation, listConversations, sendText } from '@/lib/phone/texts'
import { startCall } from '@/lib/phone/calls'
import { jobPhoneContact } from '@/lib/phone/match'
import { displayPhone, toE164 } from '@/lib/phone/numbers'
import { PhoneNotConfiguredError, TwilioError } from '@/lib/phone/twilio'

// The business phone by voice (tech spec §30): texting from the office's
// mobile number, reading texts and calls, and starting a call (IRC rings the
// user's own phone, then connects them). The same lib/phone functions as the
// Phone app's buttons.

const known = (err: unknown) => err instanceof PhoneError || err instanceof PhoneNotConfiguredError || err instanceof TwilioError

/** The number to use: `to` if given, else the job's site contact / insured */
async function recipient(args: Record<string, unknown>, ctx: McpContext): Promise<{ to: string; name: string | null; jobId: string | null; jobNumber: string | null } | McpToolResult> {
  const rawTo = typeof args.to === 'string' ? args.to.trim() : ''
  let jobId: string | null = null
  let jobNumber: string | null = null
  if (typeof args.job_number === 'string' && args.job_number.trim()) {
    const job = await jobFromArgs(args, ctx)
    if (isToolResult(job)) return job
    jobId = job.id
    jobNumber = job.job_number
  }
  if (rawTo) {
    const to = toE164(rawTo)
    if (!to) return { text: `"${rawTo}" isn't a phone number. Use find_contact to look one up.`, isError: true }
    return { to, name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : null, jobId, jobNumber }
  }
  if (!jobId) return { text: 'Who to? Give a phone number (find_contact looks one up) or a job number for its site contact.', isError: true }
  const c = await jobPhoneContact(ctx.supabase, ctx.tenantId, jobId)
  if (!c) return { text: `${jobNumber} has no phone number for the insured or site contact.`, isError: true }
  return { to: c.phone, name: c.name, jobId, jobNumber }
}

export const sendTextTool: McpTool = {
  name: 'send_text',
  title: 'Send text',
  description: [
    'Sends a text (SMS) from the office\'s business mobile number — never the user\'s own — and saves it on the job\'s Comms feed.',
    'Give `to` (a phone number; look it up with find_contact) and/or `job_number`. With only a job number it goes to the job\'s primary site contact, else the insured.',
    'Before writing it, read get_office_memory for who it\'s to. Read back who it\'s going to (name and number) and the exact words, and wait for a clear yes.',
    'Texts are plain and short: no links unless asked, sign off as the office would.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'Phone number, e.g. 0412 345 678. Leave out to text the job\'s site contact.' },
      job_number: { type: 'string', description: 'Job number the text is about, e.g. IRC1001.' },
      name: { type: 'string', description: 'Who it\'s to, if known (shown in the app).' },
      body: { type: 'string', description: 'The text, exactly as it will be sent.' },
    },
    required: ['body'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  permission: 'send.texts',

  async run(args, ctx): Promise<McpToolResult> {
    const body = typeof args.body === 'string' ? args.body.trim() : ''
    if (!body) return { text: 'What should the text say?', isError: true }
    const r = await recipient(args, ctx)
    if (isToolResult(r)) return r
    try {
      const sent = await sendText(ctx.supabase, { tenantId: ctx.tenantId, userId: ctx.userId, to: r.to, body, jobId: r.jobId, name: r.name })
      const who = sent.name ? `${sent.name} (${displayPhone(sent.to)})` : displayPhone(sent.to)
      return {
        text: `Text sent to ${who}${sent.jobNumber ? ` on ${sent.jobNumber}` : ''}.`,
        data: { to: sent.to, name: sent.name, job_number: sent.jobNumber, status: sent.status, communication_id: sent.id },
      }
    } catch (err) {
      if (known(err)) return { text: (err as Error).message, isError: true }
      throw err
    }
  },
}

export const listTextsTool: McpTool = {
  name: 'list_texts',
  title: 'List texts and calls',
  description: [
    'Reads the business phone: with `to` or `job_number`, that person\'s recent texts and calls (and voicemail transcripts); without, who\'s waiting — unread texts, missed calls and voicemails — then the latest conversations.',
    'Say names and what they said, not ids.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'A phone number to read the conversation with.' },
      job_number: { type: 'string', description: 'A job: its site contact\'s conversation.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const one = (typeof args.to === 'string' && args.to.trim()) || (typeof args.job_number === 'string' && args.job_number.trim())
    if (one) {
      const r = await recipient(args, ctx)
      if (isToolResult(r)) return r
      const conv = await getConversation(ctx.supabase, ctx.tenantId, r.to)
      const who = conv.match.name || r.name || conv.display
      if (!conv.items.length) return { text: `No texts or calls with ${who} (${conv.display}) yet.`, data: { to: conv.number, items: [] } }
      const recent = conv.items.slice(-12)
      const lines = recent.map(i => {
        const when = spokenDate(i.at)
        if (i.type === 'sms') return `- ${when}, ${i.direction === 'inbound' ? who : 'us'}: "${i.content ?? ''}"`
        return `- ${when}: ${i.direction === 'inbound' ? 'call from them' : 'call to them'} — ${i.status ?? ''}${i.content?.startsWith('Voicemail:') ? `. ${i.content}` : ''}`
      })
      return { text: [`${who} (${conv.display})${conv.match.jobNumber ? `, ${conv.match.jobNumber}` : ''}:`, ...lines].join('\n'), data: { to: conv.number, match: conv.match, items: recent } }
    }
    const convs = await listConversations(ctx.supabase, ctx.tenantId, 30)
    if (!convs.length) return { text: 'No texts or calls on the business number yet.', data: { conversations: [] } }
    const waiting = convs.filter(c => c.unread > 0)
    const line = (c: typeof convs[number]) => {
      const i = c.last
      const what = i.type === 'sms' ? `${i.direction === 'inbound' ? '' : 'we said '}"${(i.content ?? '').slice(0, 160)}"` : (i.content ?? 'call')
      return `- ${c.name || c.display}${c.jobNumber ? ` (${c.jobNumber})` : ''}, ${spokenDate(i.at)}: ${what}`
    }
    const out = waiting.length ? [`${waiting.length} waiting:`, ...waiting.map(line)] : ['Nothing unread.']
    const rest = convs.filter(c => !c.unread).slice(0, 5)
    if (rest.length) out.push('Latest:', ...rest.map(line))
    return { text: out.join('\n'), data: { waiting: waiting.length, conversations: convs.slice(0, 10) } }
  },
}

export const callPhoneTool: McpTool = {
  name: 'call_phone',
  title: 'Call from the business number',
  description: [
    'Starts a phone call from the business number: IRC rings the user\'s own mobile; when they answer (and press 1) it dials the other person, who sees the business number.',
    'Give `to` (find_contact looks numbers up) and/or `job_number` (its site contact, else the insured). Say who you\'re calling and the number, and wait for a yes.',
    'Tell the user their phone is about to ring.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'Phone number to call.' },
      job_number: { type: 'string', description: 'Job the call is about.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  permission: 'phone.calls',

  async run(args, ctx): Promise<McpToolResult> {
    const r = await recipient(args, ctx)
    if (isToolResult(r)) return r
    try {
      const call = await startCall(ctx.supabase, { tenantId: ctx.tenantId, userId: ctx.userId, to: r.to, jobId: r.jobId })
      const who = call.name || r.name || displayPhone(call.to)
      return {
        text: `Ringing your phone (${displayPhone(call.yourPhone)}) now — answer and press 1 to be put through to ${who}.`,
        data: { to: call.to, name: who, job_number: call.jobNumber, communication_id: call.id },
      }
    } catch (err) {
      if (known(err)) return { text: (err as Error).message, isError: true }
      throw err
    }
  },
}
