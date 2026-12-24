import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import type { PermissionKey } from '@/lib/permissions/catalogue'
import { sendWorkOrderEmail, type WorkOrderEmailOverrides } from '@/lib/work-orders/work-order-email'
import { buildDocumentEmailDraft, markDocumentsSentWithoutEmail, sendDocumentEmail, type DocumentEmailOverrides } from '@/lib/documents/send/email'
import type { DocumentRef } from '@/lib/documents/send/documents'
import { extraFilesPhrase } from '@/lib/email/extra-files'
import { sendForSignature } from '@/lib/signing/service'
import type { CreateSigningRequestInput } from '@/lib/signing/provider'
import { runSigningAction, type SigningAction, type SigningActionBody } from '@/lib/signing/actions'
import { signingDocumentLabel } from '@/lib/signing/documents/catalog'
import type { ExcessChoice, ExcessDecision } from '@/lib/excess/decision'
import { EXCESS_DECISION_LABELS } from '@/lib/excess/decision'
import { recordExcessDecision } from '@/lib/excess/server'
import { replyToEmail } from '@/lib/communications/reply'
import { lodgeInsurerOrder } from '@/lib/insurer-orders/lodge'
import { setJobStage } from '@/lib/jobs/set-stage'
import { STAGE_CONFIG } from '@/lib/jobs/stageConfig'
import { generateInvoice, type GenerateInvoiceInput } from '@/lib/invoices/generate'
import { voidInvoice } from '@/lib/invoices/void'
import { describeDraft, sendDraft } from '@/lib/mail/compose'
import { scheduleDraft } from '@/lib/mail/scheduled'
import { spokenSendAt } from '@/lib/mail/schedule-rules'
import { getMailbox } from '@/lib/mail/sync'
import { getLesson, setLessonActive } from '@/lib/learning/lessons'
import { setAutoConfirm } from '@/lib/learning/auto-confirm'
import { decideStage } from '@/lib/learning/promote'
import { SITUATION_LABELS, STAGE_LABELS, isSituationType, type Stage } from '@/lib/learning/stages'
import { setPlanSettings, type PlanSwitches } from '@/lib/plans/settings'
import { closeJobs, reopenJob } from '@/lib/jobs/close'
import { updateFieldJobDetails } from '@/lib/jobs/field-job-details'
import { describeJobEdit, saveJobEdit, type JobEdit } from '@/lib/jobs/details'
import { createBusiness, deleteBusiness, updateBusiness, type BusinessKind } from '@/lib/directory/businesses'
import { CLOSED_LABELS, type ClosedReason } from '@/lib/jobs/phase'
import { decideSuggestion, type Decision } from '@/lib/health/suggestions'
import { approveBill, declineBill, editBill, holdBill, reopenBill, setBillMatch } from '@/lib/bills/decide'
import { approveBankChange, enterBankDetails, rejectBankChange } from '@/lib/bills/bank-changes'
import type { OverAllocationReason } from '@/lib/bills/types'
import { cancelRun, createRun, exportRun, markRunPaid, removeLine, savePaymentSettings } from '@/lib/bills/runs'
import { sendRemittances } from '@/lib/bills/remittance'
import { setTradeAutoApprove } from '@/lib/bills/auto-approve'
import { markStatementReviewed, recheckStatement } from '@/lib/bills/statements'
import type { SupabaseClient as AnyClient } from '@supabase/supabase-js'
import { sendText } from '@/lib/phone/texts'
import { displayPhone, toE164 } from '@/lib/phone/numbers'

// What an approval request does once approved. Each operation calls the same
// shared function as the button (or voice tool) the request came from, so an
// approved action is exactly the action that was asked for. describe() gives
// the approver a plain-English summary when the request is made.

type Service = SupabaseClient<Database>

export interface OperationContext {
  service: Service
  tenantId: string
  /** Who asked — the action is done on their behalf (e.g. created_by) */
  requesterId: string | null
}

interface Operation<P> {
  describe(payload: P, ctx: OperationContext): Promise<{ summary: string; jobId: string | null }>
  /** Runs it; returns a short note of what happened */
  run(payload: P, ctx: OperationContext): Promise<string>
}

async function jobNumber(ctx: OperationContext, jobId: string | null): Promise<string> {
  if (!jobId) return 'no job'
  const { data } = await ctx.service.from('jobs').select('job_number').eq('tenant_id', ctx.tenantId).eq('id', jobId).maybeSingle()
  return data?.job_number ?? 'a job'
}

const clip = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s)

// ── The operations ──────────────────────────────────────────────────────────

const workOrderSend: Operation<{ workOrderId: string; overrides: WorkOrderEmailOverrides }> = {
  async describe(p, ctx) {
    const { data: wo } = await ctx.service.from('work_orders').select('job_id, trade_name, trade_id').eq('tenant_id', ctx.tenantId).eq('id', p.workOrderId).maybeSingle()
    const { data: trade } = wo?.trade_id
      ? await ctx.service.from('trades').select('business_name, contact_email').eq('tenant_id', ctx.tenantId).eq('id', wo.trade_id).maybeSingle()
      : { data: null }
    const to = p.overrides.to || trade?.contact_email || 'no email on file'
    return {
      summary: `Send the ${wo?.trade_name ?? 'work order'}${trade?.business_name ? ` (${trade.business_name})` : ''} work order on ${await jobNumber(ctx, wo?.job_id ?? null)} to ${to}${p.overrides.body ? ', with changed wording' : ''}${extraFilesPhrase(p.overrides.files)}`,
      jobId: wo?.job_id ?? null,
    }
  },
  async run(p, ctx) {
    await sendWorkOrderEmail(p.workOrderId, { supabase: ctx.service, tenantId: ctx.tenantId, userId: ctx.requesterId }, p.overrides)
    return 'Work order sent.'
  },
}

const documentsSend: Operation<{ refs: DocumentRef[]; mode: 'auto' | 'custom' | 'mark_sent'; overrides: DocumentEmailOverrides }> = {
  async describe(p, ctx) {
    const draft = await buildDocumentEmailDraft(p.refs, { supabase: ctx.service, tenantId: ctx.tenantId }, { replyToOrder: p.overrides.replyToOrder })
    const titles = draft.attachments.map(a => a.title).join(', ')
    const jobId = p.refs[0]?.kind === 'photos' ? p.refs[0].id : await jobOfDocument(ctx, p.refs[0])
    return {
      summary: p.mode === 'mark_sent'
        ? `Mark ${titles} as sent on ${await jobNumber(ctx, jobId)} (not emailed)`
        : `Email ${titles} on ${await jobNumber(ctx, jobId)} to ${p.overrides.to || draft.to || 'no address on file'}${draft.replyToOrder ? ', as a reply to the insurer order email' : ''}${p.overrides.body ? ', with changed wording' : ''}${extraFilesPhrase(p.overrides.files)}`,
      jobId,
    }
  },
  async run(p, ctx) {
    const ectx = { supabase: ctx.service, tenantId: ctx.tenantId, actorId: ctx.requesterId }
    const result = p.mode === 'mark_sent'
      ? await markDocumentsSentWithoutEmail(p.refs, ectx, p.overrides)
      : await sendDocumentEmail(p.refs, ectx, p.overrides)
    const changes = result.statusChanges.map(c => c.description)
    return `${p.mode === 'mark_sent' ? 'Marked as sent.' : 'Emailed.'}${changes.length ? ` ${changes.join('. ')}.` : ''}`
  },
}

async function jobOfDocument(ctx: OperationContext, ref: DocumentRef | undefined): Promise<string | null> {
  if (!ref) return null
  const table = ref.kind === 'report' ? 'reports' : ref.kind === 'invoice' ? 'invoices' : 'quotes'
  const { data } = await ctx.service.from(table).select('job_id').eq('tenant_id', ctx.tenantId).eq('id', ref.id).maybeSingle()
  return data?.job_id ?? null
}

const signingCreate: Operation<{ input: CreateSigningRequestInput; options: { moveJobToAwaitingStage?: boolean; excess?: ExcessChoice | null } }> = {
  async describe(p, ctx) {
    return {
      summary: `Send the ${signingDocumentLabel(p.input.documentType)} on ${await jobNumber(ctx, p.input.jobId)} to ${p.input.signer.name} (${p.input.signer.email}) to sign${p.options.excess?.kind === 'new_invoice' ? `, with a new excess invoice for $${p.options.excess.amountIncGst}` : ''}`,
      jobId: p.input.jobId,
    }
  },
  async run(p, ctx) {
    const result = await sendForSignature({ tenantId: ctx.tenantId, userId: ctx.requesterId }, p.input, p.options)
    return `Sent to ${result.request.signerEmail}.${result.excessInvoiceRef ? ` Excess invoice ${result.excessInvoiceRef} attached.` : ''}`
  },
}

const SIGNING_ACTION_LABELS: Record<SigningAction, string> = {
  send: 'Send', resend: 'Resend a fresh link for', revoke: 'Cancel', 'confirm-stage': 'Confirm the sign-off for', reminders: 'Change reminders for',
}

const signingAction: Operation<{ requestId: string; action: SigningAction; body: SigningActionBody }> = {
  async describe(p, ctx) {
    const { data: r } = await ctx.service.from('signing_requests').select('job_id, signer_name, document_type').eq('tenant_id', ctx.tenantId).eq('id', p.requestId).maybeSingle()
    const what = r ? `the ${signingDocumentLabel(r.document_type)} signing request to ${r.signer_name}` : 'a signing request'
    const extra = p.action === 'reminders' ? ` (turn ${p.body.enabled ? 'on' : 'off'})` : p.action === 'revoke' && typeof p.body.reason === 'string' ? ` — "${clip(p.body.reason, 80)}"` : ''
    return { summary: `${SIGNING_ACTION_LABELS[p.action]} ${what} on ${await jobNumber(ctx, r?.job_id ?? null)}${extra}`, jobId: r?.job_id ?? null }
  },
  async run(p, ctx) {
    await runSigningAction({ tenantId: ctx.tenantId, userId: ctx.requesterId }, p.requestId, p.action, p.body)
    return 'Done.'
  },
}

const replySend: Operation<{ commId: string; body: string }> = {
  async describe(p, ctx) {
    const { data: c } = await ctx.service.from('communications').select('job_id, from_email, subject').eq('tenant_id', ctx.tenantId).eq('id', p.commId).maybeSingle()
    return {
      summary: `Reply to ${c?.from_email ?? 'an email'} about "${c?.subject ?? ''}" on ${await jobNumber(ctx, c?.job_id ?? null)}: "${clip(p.body)}"`,
      jobId: c?.job_id ?? null,
    }
  },
  async run(p, ctx) {
    const result = await replyToEmail(ctx.service, ctx.tenantId, p.commId, p.body, [], ctx.requesterId)
    return `Replied to ${result.to}.`
  },
}

const orderLodge: Operation<{ orderId: string; skipAcknowledgement?: boolean }> = {
  async describe(p, ctx) {
    const { data: o } = await ctx.service.from('insurer_orders').select('claim_number, property_address, insured_name, insurer').eq('tenant_id', ctx.tenantId).eq('id', p.orderId).maybeSingle()
    return {
      summary: `Lodge the insurer order${o ? ` for ${[o.insurer, o.claim_number ? `claim ${o.claim_number}` : null, o.insured_name, o.property_address].filter(Boolean).join(', ')}` : ''} as a new job${p.skipAcknowledgement ? ', without emailing the sender an acknowledgement' : ''}`,
      jobId: null,
    }
  },
  async run(p, ctx) {
    const result = await lodgeInsurerOrder(ctx.service, p.orderId, { tenantId: ctx.tenantId, userId: ctx.requesterId, skipAcknowledgement: p.skipAcknowledgement === true })
    if (result.linkedToExisting) return `Linked to existing job ${result.jobNumber}.`
    return p.skipAcknowledgement ? `Lodged as ${result.jobNumber}, without an acknowledgement.` : `Lodged as ${result.jobNumber}.`
  },
}

const jobStage: Operation<{ jobId: string; stage: string }> = {
  async describe(p, ctx) {
    const label = (STAGE_CONFIG as Record<string, { label: string }>)[p.stage]?.label ?? p.stage
    return { summary: `Move ${await jobNumber(ctx, p.jobId)} to "${label}"`, jobId: p.jobId }
  },
  async run(p, ctx) {
    await setJobStage(ctx.service, ctx.tenantId, p.jobId, p.stage)
    return 'Stage changed.'
  },
}

// Closing jobs by hand (the old-jobs clean-up), each with its reason
const jobsClose: Operation<{ items: { jobId: string; reason: ClosedReason }[] }> = {
  async describe(p, ctx) {
    const first = p.items[0]
    const what = p.items.length === 1 ? await jobNumber(ctx, first.jobId) : `${p.items.length} jobs`
    const reasons = [...new Set(p.items.map(i => CLOSED_LABELS[i.reason]))].join(' / ')
    return { summary: `Close ${what} as ${reasons}`, jobId: p.items.length === 1 ? first.jobId : null }
  },
  async run(p, ctx) {
    const closed = await closeJobs(ctx.service as unknown as SupabaseClient, ctx.tenantId, p.items)
    return `Closed ${closed.join(', ')}.`
  },
}

// Taking a hand close off: the job's phase comes from its records again
const jobsReopen: Operation<{ jobId: string }> = {
  async describe(p, ctx) {
    return { summary: `Reopen ${await jobNumber(ctx, p.jobId)}`, jobId: p.jobId }
  },
  async run(p, ctx) {
    return `Reopened ${await reopenJob(ctx.service as unknown as SupabaseClient, ctx.tenantId, p.jobId)}.`
  },
}

// Bindi Co: a job's builder/insurer reference and address, changed from the field app
const jobDetails: Operation<{ jobId: string; reference: string; address: string }> = {
  async describe(p, ctx) {
    return { summary: `Change ${await jobNumber(ctx, p.jobId)} to reference "${clip(p.reference, 80)}", address "${clip(p.address, 120)}"`, jobId: p.jobId }
  },
  async run(p, ctx) {
    const saved = await updateFieldJobDetails(ctx.service, ctx.tenantId, p.jobId, p)
    return `Saved reference ${saved.reference}, ${saved.address}.`
  },
}

// The Job Details panel's Save (PATCH /api/jobs/[jobId]/details). jobs.edit has
// no approval level, so this is only replayed if that ever changes.
const jobEdit: Operation<{ jobId: string; edit: JobEdit; changed?: string[] }> = {
  async describe(p, ctx) {
    const job = await jobNumber(ctx, p.jobId)
    return { summary: p.changed ? `Changed the ${describeJobEdit(p.changed)} on ${job}` : `Change the details on ${job}`, jobId: p.jobId }
  },
  async run(p, ctx) {
    const { changed } = await saveJobEdit(ctx.service as never, ctx.tenantId, p.jobId, p.edit)
    return changed.length ? `Changed the ${describeJobEdit(changed)}.` : 'Nothing to change.'
  },
}

// Trades, suppliers and clients (the Trades and Clients pages). Allowed or
// not, never queued, so these are for the log; run() is the pages' own code.
const businessSave: Operation<{ kind: BusinessKind; id: string | null; name: string; values: Record<string, unknown>; added?: boolean; changed?: string[] }> = {
  async describe(p) {
    return { summary: p.added ? `Added the ${p.kind} ${p.name}` : `Changed the ${describeJobEdit(p.changed ?? ['details'])} of ${p.name}`, jobId: null }
  },
  async run(p, ctx) {
    if (p.id) await updateBusiness(ctx.service as never, ctx.tenantId, p.kind, p.id, p.values)
    else await createBusiness(ctx.service as never, ctx.tenantId, p.kind, p.values)
    return 'Saved.'
  },
}

const businessDelete: Operation<{ kind: BusinessKind; id: string; name: string }> = {
  async describe(p) {
    return { summary: `Deleted the ${p.kind} ${p.name}`, jobId: null }
  },
  async run(p, ctx) {
    await deleteBusiness(ctx.service as never, ctx.tenantId, p.kind, p.id)
    return 'Deleted.'
  },
}

const excessDecide: Operation<{ jobId: string; decision: ExcessDecision; note: string | null }> = {
  async describe(p, ctx) {
    return { summary: `Record the excess on ${await jobNumber(ctx, p.jobId)} as "${EXCESS_DECISION_LABELS[p.decision]}"${p.note ? ` — "${clip(p.note, 80)}"` : ''}`, jobId: p.jobId }
  },
  async run(p, ctx) {
    await recordExcessDecision(ctx.service, { tenantId: ctx.tenantId, jobId: p.jobId, userId: ctx.requesterId, decision: p.decision, note: p.note })
    return 'Excess decision recorded.'
  },
}

const INVOICE_TYPE_LABELS: Record<string, string> = {
  assessment: 'assessment report', make_safe: 'make safe', roof: 'roof report', leak_detection: 'leak detection report',
  excess: 'excess', balance: 'balance', quoted_amounts: 'quoted amounts', variations: 'variations', custom: 'custom',
}

const invoiceGenerate: Operation<{ input: GenerateInvoiceInput }> = {
  async describe(p, ctx) {
    const what = INVOICE_TYPE_LABELS[p.input.type] ?? p.input.type
    const amount = p.input.type === 'excess' && p.input.excessAmountIncGst ? ` for $${p.input.excessAmountIncGst}` : ''
    return { summary: `Create a ${what} invoice${amount} on ${await jobNumber(ctx, p.input.jobId)}`, jobId: p.input.jobId }
  },
  async run(p, ctx) {
    const { invoice } = await generateInvoice(ctx.service, ctx.tenantId, p.input)
    return `Created draft invoice ${invoice.invoice_ref ?? ''} for $${invoice.amount_inc_gst ?? 0}.`.replace('  ', ' ')
  },
}

const invoiceVoid: Operation<{ invoiceId: string; reason?: string | null }> = {
  async describe(p, ctx) {
    const { data } = await ctx.service.from('invoices').select('invoice_ref, amount_inc_gst, job_id').eq('tenant_id', ctx.tenantId).eq('id', p.invoiceId).maybeSingle()
    const reason = p.reason?.trim() ? ` — ${clip(p.reason.trim())}` : ''
    return { summary: `Void invoice ${data?.invoice_ref ?? ''} ($${data?.amount_inc_gst ?? 0}) on ${await jobNumber(ctx, data?.job_id ?? null)}${reason}`.replace('  ', ' '), jobId: data?.job_id ?? null }
  },
  async run(p, ctx) {
    const { invoice, warnings } = await voidInvoice(ctx.service, ctx.tenantId, p.invoiceId, { reason: p.reason, userId: ctx.requesterId })
    return [`Voided ${invoice.invoice_ref ?? 'the invoice'}.`, ...warnings].join(' ')
  },
}

/** A voice connector (or in-app assistant, via 'chat') tool call, replayed as the requester once approved */
const voiceTool: Operation<{ tool: string; args: Record<string, unknown>; via?: 'chat' }> = {
  async describe(p, ctx) {
    const { MCP_TOOLS } = await import('@/lib/mcp/tools')
    const tool = MCP_TOOLS.find(t => t.name === p.tool)
    const detail = await voiceDetail(p.tool, p.args, ctx)
    return { summary: `${tool?.title ?? p.tool} (${p.via === 'chat' ? 'by the assistant' : 'by voice'}): ${detail.text}`, jobId: detail.jobId }
  },
  async run(p, ctx) {
    const { MCP_TOOLS } = await import('@/lib/mcp/tools')
    const tool = MCP_TOOLS.find(t => t.name === p.tool)
    if (!tool) throw new Error(`Unknown voice tool ${p.tool}`)
    const out = await tool.run(p.args, { supabase: ctx.service, tenantId: ctx.tenantId, userId: ctx.requesterId ?? '', via: p.via })
    if (out.isError) throw new Error(out.text)
    return out.text
  },
}

// A text from the business number (the Phone app or a job)
const textSend: Operation<{ to: string; body: string; jobId?: string | null; name?: string | null }> = {
  async describe(p) {
    const who = p.name ? `${p.name} (${displayPhone(toE164(p.to) ?? p.to)})` : displayPhone(toE164(p.to) ?? p.to)
    return { summary: `Text ${who}: "${clip(p.body, 140)}"`, jobId: p.jobId ?? null }
  },
  async run(p, ctx) {
    const sent = await sendText(ctx.service, { tenantId: ctx.tenantId, userId: ctx.requesterId, to: p.to, body: p.body, jobId: p.jobId ?? null, name: p.name ?? null })
    return `Text sent to ${sent.name || displayPhone(sent.to)}.`
  },
}

// An email written on the Mail page; it waits in Gmail's drafts until approved
const mailSend: Operation<{ draftId: string }> = {
  async describe(p) {
    const { to, subject } = await describeDraft(p.draftId)
    return { summary: `Send the email "${clip(subject, 80)}" to ${clip(to, 120)} from the office mailbox`, jobId: null }
  },
  async run(p, ctx) {
    await sendDraft(await getMailbox(ctx.tenantId), p.draftId)
    return 'Email sent.'
  },
}

// Scheduling is sending later — approved, it goes on the schedule (or out at the next minute if the time has passed)
const mailSchedule: Operation<{ draftId: string; sendAt: string }> = {
  async describe(p) {
    const { to, subject } = await describeDraft(p.draftId)
    return { summary: `Send the email "${clip(subject, 80)}" to ${clip(to, 120)} from the office mailbox at ${spokenSendAt(p.sendAt)}`, jobId: null }
  },
  async run(p, ctx) {
    const mailbox = await getMailbox(ctx.tenantId)
    const late = new Date(p.sendAt).getTime() < Date.now() + 90_000
    if (late) {
      await sendDraft(mailbox, p.draftId)
      return 'The scheduled time had passed, so the email was sent now.'
    }
    await scheduleDraft(mailbox, ctx.requesterId, p.draftId, p.sendAt)
    return `Email scheduled for ${spokenSendAt(p.sendAt)}.`
  },
}

const FEATURE_NAMES: Record<string, string> = { action_card: 'action cards', card_recheck: 'closing out-of-date cards', order_parse: 'reading insurer orders', report: 'report writing', photo_labels: 'photo labels', waiting_on: 'when to chase', health_suggestion: 'health check suggestions' }

// A lesson the AI learned (tech spec §24), turned off or back on by a person
const lessonStatus: Operation<{ lessonId: string; active: boolean }> = {
  async describe(p, ctx) {
    const l = await getLesson(ctx.service, ctx.tenantId, p.lessonId)
    const what = l ? `"${clip(l.lesson, 100)}" (when: ${clip(l.applies_when, 80)}) for ${FEATURE_NAMES[l.feature] ?? l.feature}` : 'a lesson'
    return { summary: `${p.active ? 'Turn back on' : 'Turn off'} the AI's lesson ${what}`, jobId: null }
  },
  async run(p, ctx) {
    const { data: who } = ctx.requesterId
      ? await ctx.service.from('users').select('name').eq('tenant_id', ctx.tenantId).eq('id', ctx.requesterId).maybeSingle()
      : { data: null }
    const done = await setLessonActive(ctx.service, ctx.tenantId, p.lessonId, p.active, (who as { name: string | null } | null)?.name || 'someone in the office')
    if (!done) throw new Error('That lesson no longer exists')
    return p.active ? 'Lesson turned back on.' : 'Lesson turned off.'
  },
}

const KIND_NAMES: Record<string, string> = { invoice: 'Invoices to pay', attend_submit: 'Attend and Submit', other: 'Everything else' }

// Auto-confirm for a kind of AI proposal (tech spec §24.7): on, its proposals
// run without anyone confirming them, as the person who turned it on
const autoConfirmSet: Operation<{ feature: string; kind: string; enabled: boolean }> = {
  async describe(p) {
    const what = `${FEATURE_NAMES[p.feature] ?? p.feature} — ${KIND_NAMES[p.kind] ?? p.kind}`
    return { summary: `Turn auto-confirm ${p.enabled ? 'on' : 'off'} for ${what}`, jobId: null }
  },
  async run(p, ctx) {
    if (!ctx.requesterId) throw new Error('Auto-confirm needs someone to run as')
    await setAutoConfirm(ctx.service, ctx.tenantId, p.feature, p.kind, p.enabled, ctx.requesterId)
    return p.enabled ? 'Auto-confirm on.' : 'Auto-confirm off.'
  },
}

// Watch → try → on its own (tech spec §24.13): the owner's yes or not yet to
// IRC's offer for a kind of job, or a stage set outright
type CardStageChoice = { kind: string; accept?: boolean; stage?: Stage }
const cardStageSet: Operation<CardStageChoice> = {
  async describe(p) {
    const label = isSituationType(p.kind) ? SITUATION_LABELS[p.kind].toLowerCase() : p.kind
    const summary = p.stage ? `Set "${label}" jobs to ${STAGE_LABELS[p.stage].toLowerCase()}`
      : p.accept ? `Say yes to IRC's offer on "${label}" jobs` : `Say not yet to IRC's offer on "${label}" jobs`
    return { summary, jobId: null }
  },
  async run(p, ctx) {
    if (!ctx.requesterId) throw new Error('Changing what IRC does needs someone to run as')
    const choice = p.stage ? { stage: p.stage } : { accept: !!p.accept }
    return (await decideStage(ctx.service as unknown as SupabaseClient, ctx.tenantId, ctx.requesterId, p.kind, choice)).text
  },
}

// Job plans (tech spec §26): on or off, the daily cap and the insurer slip
const jobPlansSet: Operation<Partial<PlanSwitches>> = {
  async describe(p) {
    const parts = [
      p.enabled !== undefined ? `turn job plans ${p.enabled ? 'on' : 'off'}` : null,
      p.dailyLimit !== undefined ? `cap the planner at ${p.dailyLimit} AI requests a day` : null,
      p.insurerSlipDays !== undefined ? `tell the insurer after a ${p.insurerSlipDays}-day slip` : null,
    ].filter(Boolean).join(', ')
    return { summary: parts ? parts[0].toUpperCase() + parts.slice(1) : 'Job plan settings', jobId: null }
  },
  async run(p, ctx) {
    await setPlanSettings(ctx.service as unknown as SupabaseClient, ctx.tenantId, p)
    return p.enabled === undefined ? 'Job plan settings saved.' : p.enabled ? 'Job plans on.' : 'Job plans off.'
  },
}

const DECISION_WORDS: Record<Decision, string> = { accepted: 'Accept', dismissed: 'Dismiss', done: 'Mark done', open: 'Reopen' }

// A change the health check's review suggested (tech spec §25.5), decided on
const healthSuggestion: Operation<{ id: string; decision: Decision; note?: string | null }> = {
  async describe(p, ctx) {
    const { data } = await ctx.service.from('health_suggestions' as never).select('title').eq('tenant_id', ctx.tenantId).eq('id', p.id).maybeSingle()
    const title = (data as { title?: string } | null)?.title
    return { summary: `${DECISION_WORDS[p.decision]} the health check suggestion${title ? ` "${clip(title, 120)}"` : ''}`, jobId: null }
  },
  async run(p, ctx) {
    await decideSuggestion(ctx.service as never, ctx.tenantId, p.id, p.decision, { userId: ctx.requesterId, note: p.note })
    return `${DECISION_WORDS[p.decision]}: done.`
  },
}

/** A readable description of a voice tool call, from the same lookups as the app's operations */
async function voiceDetail(tool: string, args: Record<string, unknown>, ctx: OperationContext): Promise<{ text: string; jobId: string | null }> {
  const str = (k: string) => (typeof args[k] === 'string' ? args[k] as string : undefined)
  // The job photos and files a send carries (the approver should see them)
  const listed = (k: string) => (Array.isArray(args[k]) ? (args[k] as unknown[]).map(v => (typeof v === 'string' ? v : JSON.stringify(v))) : [])
  const extras = [
    ...listed('attach_photos').map(p => `photo ${p}`), ...listed('attach_files'), ...(listed('attach_documents').length ? [`${listed('attach_documents').length} document PDF(s)`] : []),
    ...(args.attach_email_photos ? ['the photos emailed in'] : []),
  ]
  const withExtras = (summary: string) => (extras.length ? `${summary}, attaching ${clip(extras.join(', '), 120)}` : summary)
  try {
    if (tool === 'send_work_order' && str('work_order_id')) {
      const d = await workOrderSend.describe({ workOrderId: str('work_order_id')!, overrides: { to: str('to'), body: str('body') } }, ctx)
      return { text: d.summary, jobId: d.jobId }
    }
    if (tool === 'send_documents' && Array.isArray(args.documents)) {
      const d = await documentsSend.describe({ refs: args.documents as DocumentRef[], mode: 'custom', overrides: { to: str('to'), body: str('body') } }, ctx)
      return { text: withExtras(d.summary), jobId: d.jobId }
    }
    if (tool === 'reply_to_email' && str('email_id')) {
      const d = await replySend.describe({ commId: str('email_id')!, body: str('body') ?? '' }, ctx)
      return { text: withExtras(d.summary), jobId: d.jobId }
    }
    if (tool === 'lodge_order' && str('order_id')) {
      const d = await orderLodge.describe({ orderId: str('order_id')!, skipAcknowledgement: args.skip_acknowledgement === true }, ctx)
      return { text: d.summary, jobId: null }
    }
    if (tool === 'resend_signing_request' && str('request_id')) {
      const d = await signingAction.describe({ requestId: str('request_id')!, action: 'resend', body: {} }, ctx)
      return { text: d.summary, jobId: d.jobId }
    }
  } catch (err) {
    console.error(`[approvals] couldn't describe ${tool}:`, err)
  }
  const shown = Object.entries(args)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${clip(typeof v === 'string' ? v : JSON.stringify(v), 80)}`)
    .join('; ')
  return { text: shown || 'no details', jobId: null }
}

// Trade and supplier invoices (lib/bills). Admin-only by default, so these
// are logged rather than queued; run() is the same shared function as the
// Bills to pay screen's button.
type BillDecision =
  | { billId: string; decision: 'approve'; overAllocationReason?: OverAllocationReason | null; note?: string | null; acknowledged?: string[] }
  | { billId: string; decision: 'decline'; reason: string; note?: string | null }
  | { billId: string; decision: 'edit'; edit: Record<string, unknown> }
  | { billId: string; decision: 'match'; jobId: string | null; workOrderId: string | null; tradeId?: string | null }
  | { billId: string; decision: 'hold'; onHold: boolean; note?: string | null }
  | { billId: string; decision: 'reopen' }

const BILL_VERBS: Record<BillDecision['decision'], string> = { approve: 'Approve', decline: 'Decline', edit: 'Correct', match: 'Match', hold: 'Hold', reopen: 'Reopen' }

const billDecide: Operation<BillDecision> = {
  async describe(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    const { data: bill } = await db.from('bills').select('job_id, trade_id, supplier_name, invoice_number, amount_inc_gst, kind').eq('tenant_id', ctx.tenantId).eq('id', p.billId).maybeSingle()
    const { data: trade } = bill?.trade_id ? await db.from('trades').select('business_name').eq('tenant_id', ctx.tenantId).eq('id', bill.trade_id).maybeSingle() : { data: null }
    const who = (trade?.business_name as string | undefined) ?? (bill?.supplier_name as string | undefined) ?? 'a trade'
    const amount = bill?.amount_inc_gst != null ? ` ($${Number(bill.amount_inc_gst).toLocaleString('en-AU', { minimumFractionDigits: 2 })})` : ''
    const verb = p.decision === 'hold' ? (p.onHold ? 'Put on hold' : 'Take off hold') : BILL_VERBS[p.decision]
    const jobId = p.decision === 'match' ? p.jobId : (bill?.job_id as string | null) ?? null
    const extra = p.decision === 'decline' ? ` — ${p.reason}` : p.decision === 'approve' && p.overAllocationReason ? ` over its allocation (${p.overAllocationReason.replace('_', ' ')})` : ''
    return { summary: `${verb} ${who}'s ${bill?.kind === 'deposit' ? 'deposit ' : ''}invoice ${bill?.invoice_number ?? ''}${amount} on ${await jobNumber(ctx, jobId)}${extra}`.replace(/\s+/g, ' '), jobId }
  },
  async run(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    const base = { tenantId: ctx.tenantId, userId: ctx.requesterId ?? '', billId: p.billId }
    if (p.decision === 'approve') await approveBill(db, { ...base, overAllocationReason: p.overAllocationReason, note: p.note, acknowledged: p.acknowledged })
    else if (p.decision === 'decline') await declineBill(db, { ...base, reason: p.reason, note: p.note })
    else if (p.decision === 'edit') await editBill(db, { ...base, edit: p.edit })
    else if (p.decision === 'match') await setBillMatch(db, { ...base, jobId: p.jobId, workOrderId: p.workOrderId, tradeId: p.tradeId })
    else if (p.decision === 'hold') await holdBill(db, { ...base, onHold: p.onHold, note: p.note })
    else await reopenBill(db, base)
    return 'Done.'
  },
}

type BankDecision =
  | { decision: 'approve'; changeId: string; confirmedWith?: string | null; note?: string | null }
  | { decision: 'reject'; changeId: string; note?: string | null }
  | { decision: 'enter'; tradeId: string; bsb: string; accountNumber: string; accountName?: string | null; confirmedWith?: string | null }

const bankDecide: Operation<BankDecision> = {
  async describe(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    let tradeId: string | null = p.decision === 'enter' ? p.tradeId : null
    let isChange = false
    if (p.decision !== 'enter') {
      const { data } = await db.from('trade_bank_changes').select('trade_id, old_account_number').eq('tenant_id', ctx.tenantId).eq('id', p.changeId).maybeSingle()
      tradeId = (data?.trade_id as string | undefined) ?? null
      isChange = !!data?.old_account_number
    }
    const { data: trade } = tradeId ? await db.from('trades').select('business_name').eq('tenant_id', ctx.tenantId).eq('id', tradeId).maybeSingle() : { data: null }
    const who = (trade?.business_name as string | undefined) ?? 'a trade'
    const what = p.decision === 'enter' ? `Enter bank details for ${who}` : `${p.decision === 'approve' ? 'Approve' : 'Reject'} ${isChange ? 'changed' : 'new'} bank details for ${who}`
    const confirmed = p.decision !== 'reject' && p.confirmedWith ? ` (confirmed by phone with ${clip(p.confirmedWith, 60)})` : ''
    return { summary: `${what}${confirmed}`, jobId: null }
  },
  async run(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    const userId = ctx.requesterId ?? ''
    if (p.decision === 'approve') await approveBankChange(db, { tenantId: ctx.tenantId, userId, changeId: p.changeId, confirmedWith: p.confirmedWith, note: p.note })
    else if (p.decision === 'reject') await rejectBankChange(db, { tenantId: ctx.tenantId, userId, changeId: p.changeId, note: p.note })
    else await enterBankDetails(db, { tenantId: ctx.tenantId, userId, tradeId: p.tradeId, bsb: p.bsb, accountNumber: p.accountNumber, accountName: p.accountName, confirmedWith: p.confirmedWith })
    return 'Done.'
  },
}

type PaymentRunAction =
  | { action: 'create'; payDate: string; billIds: string[]; note?: string | null }
  | { action: 'remove_line'; runId: string; lineId: string }
  | { action: 'export'; runId: string }
  | { action: 'mark_paid'; runId: string; paidDate: string }
  | { action: 'cancel'; runId: string }
  | { action: 'settings'; settings: Record<string, unknown> }

const paymentRunAct: Operation<PaymentRunAction> = {
  async describe(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    if (p.action === 'settings') return { summary: 'Change the payment settings (NAB direct entry details)', jobId: null }
    if (p.action === 'create') return { summary: `Make a payment run of ${p.billIds.length} invoice${p.billIds.length === 1 ? '' : 's'} to pay on ${p.payDate}`, jobId: null }
    const { data: run } = await db.from('payment_runs').select('run_number, total').eq('tenant_id', ctx.tenantId).eq('id', p.runId).maybeSingle()
    const name = run ? `payment run ${run.run_number} ($${Number(run.total).toLocaleString('en-AU', { minimumFractionDigits: 2 })})` : 'a payment run'
    const summary = p.action === 'remove_line' ? `Take a trade out of ${name}`
      : p.action === 'export' ? `Download the NAB ABA file for ${name}`
      : p.action === 'mark_paid' ? `Mark ${name} paid on ${p.paidDate}`
      : `Cancel ${name}`
    return { summary, jobId: null }
  },
  async run(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    const userId = ctx.requesterId ?? ''
    if (p.action === 'create') {
      const { run } = await createRun(db, { tenantId: ctx.tenantId, userId, payDate: p.payDate, billIds: p.billIds, note: p.note })
      return `Payment run ${run.run_number} made.`
    }
    if (p.action === 'remove_line') await removeLine(db, { tenantId: ctx.tenantId, runId: p.runId, lineId: p.lineId })
    else if (p.action === 'export') await exportRun(db, { tenantId: ctx.tenantId, userId, runId: p.runId })
    else if (p.action === 'mark_paid') await markRunPaid(db, { tenantId: ctx.tenantId, userId, runId: p.runId, paidDate: p.paidDate })
    else if (p.action === 'cancel') await cancelRun(db, { tenantId: ctx.tenantId, userId, runId: p.runId })
    else await savePaymentSettings(db, ctx.tenantId, userId, p.settings)
    return 'Done.'
  },
}

type RemittanceSend = { runId: string; lineId?: string | null }

const remittanceSend: Operation<RemittanceSend> = {
  async describe(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    const { data: run } = await db.from('payment_runs').select('run_number').eq('tenant_id', ctx.tenantId).eq('id', p.runId).maybeSingle()
    let who = 'every trade'
    if (p.lineId) {
      const { data: line } = await db.from('payment_run_lines').select('trade_id').eq('tenant_id', ctx.tenantId).eq('id', p.lineId).maybeSingle()
      const { data: trade } = line?.trade_id ? await db.from('trades').select('business_name').eq('tenant_id', ctx.tenantId).eq('id', line.trade_id).maybeSingle() : { data: null }
      who = (trade?.business_name as string | undefined) ?? 'a trade'
    }
    return { summary: `Email the remittance for payment run ${run?.run_number ?? ''} to ${who}`.replace(/\s+/g, ' '), jobId: null }
  },
  async run(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    const results = await sendRemittances(db, { tenantId: ctx.tenantId, userId: ctx.requesterId ?? '', runId: p.runId, lineId: p.lineId })
    const sent = results.filter(r => r.status === 'sent').length
    const problems = results.filter(r => r.status === 'failed' || r.status === 'no_email').map(r => `${r.trade_name ?? 'A trade'}: ${r.error}`)
    return `${sent} sent.${problems.length ? ` ${problems.join(' ')}` : ''}`
  },
}

type BillAutoApprove = { tradeId: string; enabled: boolean }

const billAutoApprove: Operation<BillAutoApprove> = {
  async describe(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    const { data: trade } = await db.from('trades').select('business_name').eq('tenant_id', ctx.tenantId).eq('id', p.tradeId).maybeSingle()
    return { summary: `Turn ${p.enabled ? 'on' : 'off'} auto-approve for ${(trade?.business_name as string | undefined) ?? 'a trade'}'s invoices`, jobId: null }
  },
  async run(p, ctx) {
    await setTradeAutoApprove(ctx.service as unknown as AnyClient, { tenantId: ctx.tenantId, userId: ctx.requesterId ?? '', tradeId: p.tradeId, enabled: p.enabled })
    return 'Done.'
  },
}

type StatementAct = { id: string; action: 'reviewed' | 'to_review' | 'recheck' }

const statementAct: Operation<StatementAct> = {
  async describe(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    const { data: s } = await db.from('supplier_statements').select('supplier_name, statement_date').eq('tenant_id', ctx.tenantId).eq('id', p.id).maybeSingle()
    const which = `${(s?.supplier_name as string | undefined) ?? 'a supplier'}'s statement${s?.statement_date ? ` of ${s.statement_date}` : ''}`
    const verb = p.action === 'reviewed' ? 'Mark as checked' : p.action === 'to_review' ? 'Put back to check' : 'Compare again'
    return { summary: `${verb}: ${which}`, jobId: null }
  },
  async run(p, ctx) {
    const db = ctx.service as unknown as AnyClient
    if (p.action === 'recheck') await recheckStatement(db, ctx.tenantId, p.id)
    else await markStatementReviewed(db, { tenantId: ctx.tenantId, userId: ctx.requesterId ?? '', id: p.id, reviewed: p.action === 'reviewed' })
    return 'Done.'
  },
}

export const OPERATIONS = {
  'work_order.send': workOrderSend,
  'documents.send': documentsSend,
  'signing.create': signingCreate,
  'signing.action': signingAction,
  'reply.send': replySend,
  'order.lodge': orderLodge,
  'job.stage': jobStage,
  'jobs.close': jobsClose,
  'jobs.reopen': jobsReopen,
  'job.details': jobDetails,
  'job.edit': jobEdit,
  'business.save': businessSave,
  'business.delete': businessDelete,
  'excess.decide': excessDecide,
  'invoice.generate': invoiceGenerate,
  'invoice.void': invoiceVoid,
  'mail.send': mailSend,
  'text.send': textSend,
  'mail.schedule': mailSchedule,
  'lesson.status': lessonStatus,
  'auto_confirm.set': autoConfirmSet,
  'card_stage.set': cardStageSet,
  'job_plans.set': jobPlansSet,
  'health.suggestion': healthSuggestion,
  'bill.decide': billDecide,
  'bank.decide': bankDecide,
  'payment_run.act': paymentRunAct,
  'remittance.send': remittanceSend,
  'bill.auto_approve': billAutoApprove,
  'statement.act': statementAct,
  'voice.tool': voiceTool,
} satisfies Record<string, Operation<never>>

export type OperationKey = keyof typeof OPERATIONS
export type OperationPayload<K extends OperationKey> = Parameters<typeof OPERATIONS[K]['run']>[0]

export function isOperation(value: string): value is OperationKey {
  return value in OPERATIONS
}

/** Which permission each app operation stands for (voice tools carry their own) */
export const OPERATION_ACTIONS: Record<Exclude<OperationKey, 'voice.tool'>, PermissionKey> = {
  'work_order.send': 'send.work_orders',
  'documents.send': 'send.documents',
  'signing.create': 'send.signing',
  'signing.action': 'send.signing',
  'reply.send': 'send.replies',
  'order.lodge': 'orders.lodge',
  'job.stage': 'jobs.change_stage',
  'jobs.close': 'jobs.change_stage',
  'jobs.reopen': 'jobs.change_stage',
  'job.details': 'jobs.edit',
  'job.edit': 'jobs.edit',
  'business.save': 'jobs.edit',
  'business.delete': 'records.delete',
  'excess.decide': 'excess.decide',
  'invoice.generate': 'invoices.manage',
  'invoice.void': 'invoices.manage',
  'mail.send': 'mail.send',
  'text.send': 'send.texts',
  'mail.schedule': 'mail.send',
  'lesson.status': 'settings.edit',
  'auto_confirm.set': 'settings.edit',
  'card_stage.set': 'settings.edit',
  'job_plans.set': 'settings.edit',
  'health.suggestion': 'health.view',
  'bill.decide': 'bills.approve',
  'bank.decide': 'bills.bank_details',
  'payment_run.act': 'bills.pay',
  'remittance.send': 'bills.remittance',
  'bill.auto_approve': 'bills.approve',
  'statement.act': 'bills.approve',
}
