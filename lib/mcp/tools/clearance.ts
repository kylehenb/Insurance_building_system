import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { findJob, normaliseJobNumber } from '@/lib/mcp/tools/work-orders'
import { getDocumentEmail, sendDocuments } from '@/lib/mcp/tools/documents'
import {
  CLEARANCE_CONTACT_METHODS,
  clearanceCall,
  clearanceQuoteId,
  clearanceUserName,
} from '@/lib/documents/clearance'
import type { TccCallDetails } from '@/lib/documents/print-data'

// The clearance certificate (Telephone Clearance Certificate) by voice and
// on action cards: filled in from the clearance call with flat fields (so a
// card step shows them as its form), then previewed and sent as the job's
// "tcc" document through get_document_email / send_documents — the same
// send as the quote's TCC dialog (template, recipients, comms record).

const CALL_PROPERTIES = {
  job_number: { type: 'string', description: 'Job number, e.g. IRC1001.' },
  date_contacted: { type: 'string', description: 'When the insured confirmed the repairs, e.g. 2026-12-20 or "20 December 2026". Leave out for today.' },
  time_contacted: { type: 'string', description: 'The time of that call or message, e.g. 15:30 or 3:30pm. Leave out for now (Perth).' },
  contact_method: { type: 'string', enum: [...CLEARANCE_CONTACT_METHODS], description: 'How the insured confirmed it. Leave out for a phone call.' },
  completed_by: { type: 'string', description: 'Who spoke to the insured. Leave out for the user.' },
} as const

const LABEL: Record<keyof TccCallDetails, string> = { date: 'date', time: 'time', method: 'contact method', completedBy: 'completed by' }

type Prepared = { document: { kind: 'tcc'; id: string; tcc: TccCallDetails }; call: TccCallDetails; defaulted: (keyof TccCallDetails)[]; jobNumber: string; address: string | null }

/** The job, its certificate's quote and the call details, or why not. */
async function prepare(args: Record<string, unknown>, ctx: McpContext): Promise<Prepared | McpToolResult> {
  const str = (k: string) => (typeof args[k] === 'string' ? args[k] as string : null)
  const jobNumber = normaliseJobNumber(str('job_number') ?? '')
  if (!jobNumber) return { text: 'Which job?', isError: true }
  const { job, closeMatches } = await findJob(jobNumber, ctx)
  if (!job) {
    return {
      text: closeMatches.length ? `No job ${jobNumber}. Did you mean ${closeMatches.join(', ')}?` : `No job ${jobNumber} found.`,
      data: { job_number: jobNumber, close_matches: closeMatches },
      isError: true,
    }
  }
  const quoteId = await clearanceQuoteId(ctx, job.id)
  if (!quoteId) return { text: `${job.job_number} has no quote, and the clearance certificate is made from the job's quote. Add the quote first.`, isError: true }

  const { call, defaulted } = clearanceCall(
    { date: str('date_contacted'), time: str('time_contacted'), method: str('contact_method'), completedBy: str('completed_by') },
    { completedBy: await clearanceUserName(ctx, ctx.userId) },
  )
  return { document: { kind: 'tcc', id: quoteId, tcc: call }, call, defaulted, jobNumber: job.job_number, address: job.property_address ?? null }
}

const isResult = (v: unknown): v is McpToolResult => !!v && typeof v === 'object' && 'text' in v

const callLine = (c: TccCallDetails) =>
  `${c.method} on ${c.date || 'no date'} at ${c.time || 'no time'}, completed by ${c.completedBy || 'nobody named'}`

function callWarnings(p: Prepared): string[] {
  const out: string[] = []
  const filled = p.defaulted.filter(k => k !== 'completedBy' || p.call.completedBy)
  if (filled.length) out.push(`Filled in by default: ${filled.map(k => `${LABEL[k]} ${p.call[k]}`).join(', ')} — check these match the clearance call.`)
  if (!p.call.completedBy) out.push('No one is named as completing the call — say who spoke to the insured.')
  return out
}

export const getClearanceCertificate: McpTool = {
  name: 'get_clearance_certificate',
  title: 'Preview clearance certificate',
  description: [
    'Fills in a job\'s clearance certificate (Telephone Clearance Certificate, TCC; also called a repair clearance or completion certificate) —',
    'the insured confirmed the repairs are complete and they\'re satisfied — and shows the email that sends it: recipients (the insurer), subject, body, warnings.',
    'Pass what the user says about the clearance call: when, how (phone call, text, email, in person) and who made it; anything left out defaults to today, now, a phone call, by the user, and is flagged to check.',
    'Sends nothing. Use it before send_clearance_certificate and read back the call details, recipients and warnings. preview_document with kind "tcc" gives the PDF itself.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: CALL_PROPERTIES,
    required: ['job_number'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const p = await prepare(args, ctx)
    if (isResult(p)) return p
    const email = await getDocumentEmail.run({ documents: [p.document] }, ctx)
    if (email.isError) return email
    const data = (email.data ?? {}) as Record<string, unknown>
    const warnings = [...callWarnings(p), ...(Array.isArray(data.warnings) ? data.warnings.map(String) : [])]
    const emailLines = email.text.split('\n').filter(l => !l.startsWith('Warnings: '))
    return {
      text: [
        `Clearance certificate for ${p.jobNumber}${p.address ? `, ${p.address}` : ''}: ${callLine(p.call)}.`,
        ...(warnings.length ? [`Warnings: ${warnings.join(' ')}`] : []),
        ...emailLines,
      ].join('\n'),
      data: {
        ...data,
        job_number: p.jobNumber,
        document: p.document,
        call: p.call,
        defaulted: p.defaulted,
        warnings,
      },
    }
  },
}

export const sendClearanceCertificate: McpTool = {
  name: 'send_clearance_certificate',
  title: 'Send clearance certificate',
  description: [
    'Fills in and emails a job\'s clearance certificate (Telephone Clearance Certificate, TCC) as a PDF — the insured confirmed the repairs are complete and they\'re satisfied —',
    'exactly like the quote\'s "Telephone Clearance Certificate" → Email, to the insurer by the TCC template.',
    'Sending it records the job\'s completion sign-off (the first time only), which moves the job on from awaiting sign-off.',
    'ONLY call this after get_clearance_certificate, once you have read back the call details, recipients and warnings and the user has clearly said yes.',
    'Pass the same call details as the preview. Leave out to, cc, subject and body for the standard email.',
    'The same certificate to the same people within 10 minutes is refused as a likely repeat; pass resend: true only if the user confirms.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      ...CALL_PROPERTIES,
      to: { type: 'string', description: 'Send to these addresses instead of the insurer (comma-separate several). Only when the user gave them.' },
      cc: { type: 'string', description: 'Replace the default Cc. Empty string for no Cc.' },
      subject: { type: 'string', description: 'Replacement subject. Leave out for the standard subject.' },
      body: { type: 'string', description: 'Full replacement email body (plain text). Keep the {signature} line where it is. Start from the standard body from get_clearance_certificate.' },
      resend: { type: 'boolean', description: 'The user confirmed sending the same certificate to the same people again within 10 minutes.' },
    },
    required: ['job_number'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  permission: 'send.documents',

  async run(args, ctx): Promise<McpToolResult> {
    const p = await prepare(args, ctx)
    if (isResult(p)) return p
    const passOn = Object.fromEntries(['to', 'cc', 'subject', 'body', 'resend'].filter(k => args[k] !== undefined).map(k => [k, args[k]]))
    const res = await sendDocuments.run({ documents: [p.document], ...passOn }, ctx)
    if (res.isError) return res
    return {
      text: `${res.text} Certificate: ${callLine(p.call)}.`,
      data: { ...(res.data ?? {}), job_number: p.jobNumber, call: p.call },
    }
  },
}
