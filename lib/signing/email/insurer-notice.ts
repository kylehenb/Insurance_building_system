import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { resolveInsurerEmailRecipients } from '@/lib/contacts/email-routing'
import { findOrderThread } from '@/lib/documents/send/order-thread'
import { ensureAngleBrackets } from '@/lib/email/build-raw'
import { composeStandardEmail } from '@/lib/email/compose'
import { renderRichTemplate } from '@/lib/email/rich-text'
import { documentTemplateVars, renderTemplate, resolveEmailTemplate } from '@/lib/email/templates'
import type { ExcessContext } from '@/lib/excess/decision'
import { loadExcessContext } from '@/lib/excess/server'
import { logError } from '@/lib/health/errors'
import { isFieldAppJob } from '@/lib/jobs/field-app'
import { replySubject } from '@/lib/mail/compose-rules'
import { SIGNER_CONTACT } from '@/lib/signing/config'
import { signingDocumentLabel } from '@/lib/signing/documents/catalog'
import { formatSigningDate } from '@/lib/signing/format'
import type { SigningRequestRow } from '@/lib/signing/types'
import { isValidEmail, sendEmailViaGmail } from './gmail'

// Tells the insurer the insured has signed, straight after the signature
// (template 'signing_insurer_notice'). Insurers ask this on most jobs. It goes
// as a reply on the authorisation email's thread when there is one, else the
// order's thread, else as a new email.
//
// It never says the excess is unpaid: payments are only reconciled in batches,
// so all we know at signing is that it was invoiced (lib/excess/decision.ts).

type Service = SupabaseClient<Database>
type Job = Database['public']['Tables']['jobs']['Row']
type Tenant = Database['public']['Tables']['tenants']['Row']

const NO_REPLY = /no-?reply|do-?not-?reply/i
/** "Authorised Job CHCCLM…", "New Works Authority - CHCCLM…" */
const AUTHORISATION_SUBJECT = /\bauthori[sz](ed|ation)\b|\bworks? authority\b/i

export interface InsurerNoticeResult {
  sent: boolean
  to?: string
  /** Why it wasn't sent, in words the office can act on */
  skipped?: string
}

/** What the email says about the excess; blank when there's none to collect or nothing has been decided. */
export function excessNoteFor(ctx: Pick<ExcessContext, 'applies' | 'decision' | 'invoices'>): string {
  if (!ctx.applies) return ''
  if (ctx.decision === 'already_paid') return 'The excess has been received.'
  if (ctx.decision !== null && ctx.decision !== 'collect') return ''
  const issued = ctx.invoices.filter(i => i.status && i.status !== 'draft')
  if (!issued.length) return ''
  return issued.every(i => i.paidDate || i.status === 'paid')
    ? 'The excess has been received.'
    : 'We will monitor for the excess payment and let you know if there are any issues.'
}

/** The latest email from the insurer authorising the works, to reply to. */
async function authorisationEmail(service: Service, job: Job, insurerAddresses: string[]) {
  const known = new Set(insurerAddresses.map(a => a.toLowerCase()))
  const { data, error } = await service
    .from('communications')
    .select('thread_id, gmail_message_id, subject, from_email')
    .eq('tenant_id', job.tenant_id)
    .eq('job_id', job.id)
    .eq('type', 'email')
    .eq('direction', 'inbound')
    .order('created_at', { ascending: false })
    .limit(200)
  if (error) console.error(`[signing] authorisation email lookup failed for job ${job.id}:`, error)
  return (data ?? []).find(c =>
    c.thread_id && known.has(c.from_email?.trim().toLowerCase() ?? '') && AUTHORISATION_SUBJECT.test(c.subject ?? '')) ?? null
}

/**
 * Never throws: the signature is already saved, so a failure is logged and
 * left as a note on the job for the office to send it themselves.
 */
export async function sendInsurerSignedNotice(service: Service, params: {
  request: SigningRequestRow
  job: Job
  tenant: Tenant
}): Promise<InsurerNoticeResult> {
  const { request, job, tenant } = params
  // Nobody to tell
  if (job.job_type === 'private' || isFieldAppJob(job)) return { sent: false, skipped: 'Not an insurer job' }

  let result: InsurerNoticeResult
  try {
    result = await send(service, request, job, tenant)
  } catch (err) {
    await logError('signing-insurer-notice', err, { tenantId: job.tenant_id, jobId: job.id, detail: { requestId: request.id } })
    result = { sent: false, skipped: 'The email could not be sent' }
  }
  if (!result.sent) {
    const { error } = await service.from('communications').insert({
      tenant_id: job.tenant_id,
      job_id: job.id,
      type: 'note',
      contact_name: 'Note',
      content: `The insurer was not emailed that the ${signingDocumentLabel(request.document_type)} has been signed: ${result.skipped}.`,
      source: 'signing_insurer_notice_skipped',
    })
    if (error) console.error(`[signing] insurer notice note failed for ${request.id}:`, error)
  }
  return result
}

async function send(service: Service, request: SigningRequestRow, job: Job, tenant: Tenant): Promise<InsurerNoticeResult> {
  // The email says trades are being allocated, which isn't so on these
  if (job.override_stage === 'on_hold') return { sent: false, skipped: 'The job is on hold' }
  const { phase } = job as Job & { phase?: string | null } // newer than the generated types
  if (phase === 'closed' || job.override_stage === 'cancelled') return { sent: false, skipped: 'The job is closed' }

  const { data: client } = job.client_id
    ? await service.from('clients').select('submission_email, adjuster_submission_email')
        .eq('id', job.client_id).eq('tenant_id', job.tenant_id).maybeSingle()
    : { data: null }
  const orderSender = job.order_sender_email?.trim() || null
  const routing = resolveInsurerEmailRecipients({
    orderSenderEmail: orderSender,
    orderSenderName: job.order_sender_name,
    adjusterSubmissionEmail: client?.adjuster_submission_email?.trim() || null,
    insurerSubmissionEmail: client?.submission_email?.trim() || null,
  })
  const from = tenant.contact_email?.trim() || SIGNER_CONTACT.email
  const usable = [...routing.to, ...routing.cc].filter(e =>
    isValidEmail(e) && !NO_REPLY.test(e) && e.toLowerCase() !== from.toLowerCase())
  if (!usable.length) return { sent: false, skipped: 'There is no email address for the insurer on the job' }

  const authorisation = await authorisationEmail(service, job, usable)
  const orderThread = authorisation ? null : await findOrderThread(service, job.tenant_id, job.id)
  // Whoever authorised the works, with the job's other insurer addresses copied in
  const primary = authorisation?.from_email?.trim() || usable[0]
  const seen = new Set([primary.toLowerCase()])
  const copied = usable.filter(e => !seen.has(e.toLowerCase()) && !!seen.add(e.toLowerCase()))

  // Only the live app writes to insurers: a document signed on a test copy
  // (Vercel preview, a developer's machine) sends this to the office instead
  const live = process.env.VERCEL_ENV === 'production'
  const to = live ? primary : from
  const cc = live && copied.length ? copied.join(', ') : undefined
  const thread = !live ? null
    : authorisation ? {
        threadId: authorisation.thread_id,
        inReplyTo: authorisation.gmail_message_id ? ensureAngleBrackets(authorisation.gmail_message_id) : undefined,
        references: undefined,
        subject: replySubject(authorisation.subject ?? ''),
      }
    : orderThread ? {
        threadId: orderThread.threadId,
        inReplyTo: orderThread.inReplyTo ?? undefined,
        references: orderThread.references ?? undefined,
        subject: orderThread.subject,
      }
    : null

  const documentName = signingDocumentLabel(request.document_type)
  const template = await resolveEmailTemplate(service, tenant.id, 'signing_insurer_notice', job.client_id)
  const vars = {
    // An authorisation comes from a shared inbox many people write from: "Hi team,"
    ...documentTemplateVars({
      job, tenant,
      contactName: !authorisation && primary === orderSender ? job.order_sender_name?.trim().split(/\s+/)[0] || null : null,
    }),
    document_name: documentName,
    signed_date: formatSigningDate(request.signed_at ?? new Date().toISOString()),
    excess_note: excessNoteFor(await loadExcessContext(service, job.tenant_id, job.id)),
  }
  const { html, text } = composeStandardEmail(renderRichTemplate(template.body, vars), tenant)
  const ownSubject = renderTemplate(template.subject, vars).trim() || `Signed ${documentName} - ${job.job_number}`
  const subject = live ? thread?.subject || ownSubject : `[Test – would go to ${primary}] ${ownSubject}`

  const sent = await sendEmailViaGmail(service, {
    from, fromName: tenant.trading_name || tenant.name, to, cc, subject, text, html,
    inReplyTo: thread?.inReplyTo, references: thread?.references, threadId: thread?.threadId,
  })

  const { error } = await service.from('communications').insert({
    tenant_id: job.tenant_id,
    job_id: job.id,
    type: 'email',
    direction: 'outbound',
    contact_type: 'insurer',
    contact_detail: to,
    subject,
    content: text,
    body_text: text,
    from_email: from,
    to_email: [to, cc].filter(Boolean).join(', '),
    thread_id: sent.threadId ?? thread?.threadId ?? null,
    gmail_message_id: sent.gmailId,
    source: 'signing_insurer_notice',
  })
  if (error) console.error(`[signing] communications insert (signing_insurer_notice) failed for ${request.id}:`, error)
  return { sent: true, to: [to, cc].filter(Boolean).join(', ') }
}
