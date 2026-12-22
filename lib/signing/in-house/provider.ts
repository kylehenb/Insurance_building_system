import { randomUUID } from 'node:crypto'
import type { Json } from '@/lib/supabase/database.types'
import { createServiceClient } from '@/lib/supabase/server'
import { QuoteDocumentError } from '@/lib/documents/quote-document-data'
import { BUILDING_CONTRACT_THRESHOLD, DEFAULT_EXPIRY_DAYS, SIGNING_LOCK_TIMEOUT_MS, signingLinkFor } from '@/lib/signing/config'
import { getSigningDocumentType } from '@/lib/signing/documents/registry'
import type { SigningDocumentType } from '@/lib/signing/documents/types'
import { isValidEmail } from '@/lib/signing/email/gmail'
import { sendSigningRequestEmail, SigningEmailError } from '@/lib/signing/email/messages'
import { logSigningEvent } from '@/lib/signing/events'
import { FieldLocationError, locateSignatureFields } from '@/lib/signing/pdf/locate-fields'
import {
  SigningError,
  type CreateSigningRequestInput,
  type SendSigningRequestOptions,
  type SignedDocument,
  type SigningActor,
  type SigningProvider,
} from '@/lib/signing/provider'
import { loadJobAndTenant, loadRequestForTenant, persistExpiryIfDue } from '@/lib/signing/repository'
import { downloadSigningPdf, pageImagePath, removeSigningPdf, sourcePdfPath, uploadSigningFile, uploadSigningPdf } from '@/lib/signing/storage'
import { renderPdfPages } from '@/lib/pdf/render-pdf-pages'
import type { DisplayBlock } from '@/lib/signing/types'
import { generateSigningToken, hashSigningToken, sha256Hex } from '@/lib/signing/tokens'
import { effectiveStatus, toSigningRequestSummary, type LocatedSignatureField, type SigningRequestRow, type SigningRequestSummary } from '@/lib/signing/types'
import { signedFilename } from '@/lib/signing/completion'

// In-house signing: IRC Master generates the PDF, emails a single-use link,
// shows the document on its own /sign/[token] page and stamps the signature
// itself (signer side: ./signer.ts). No external service.

const MAX_NAME = 120

function cleanSigner(input: CreateSigningRequestInput['signer']) {
  const name = input.name?.trim().replace(/\s+/g, ' ') ?? ''
  const email = input.email?.trim() ?? ''
  const phone = input.phone?.trim() || null
  if (!name) throw new SigningError('Enter the signer’s name', 400)
  if (name.length > MAX_NAME) throw new SigningError('The signer’s name is too long', 400)
  if (!isValidEmail(email)) throw new SigningError('Enter a valid email address for the signer', 400)
  if (phone && !/^[+\d][\d\s()-]{5,20}$/.test(phone)) throw new SigningError('The phone number doesn’t look right', 400)
  return { name, email, phone }
}

/**
 * Images of the exact source pages, so the signer sees the real document.
 * If rendering or uploading fails the request still works: the signer page
 * falls back to the large-print reading view.
 */
async function storePageImages(
  service: ReturnType<typeof createServiceClient>,
  sourcePath: string,
  pdf: Uint8Array,
): Promise<{ block: Extract<DisplayBlock, { type: 'pages' }> | null; paths: string[] }> {
  const paths: string[] = []
  try {
    const pages = await renderPdfPages(pdf, { format: 'png' })
    for (let i = 0; i < pages.length; i++) {
      const pagePath = pageImagePath(sourcePath, i + 1)
      await uploadSigningFile(service, pagePath, new Uint8Array(pages[i].image), pages[i].contentType)
      paths.push(pagePath)
    }
    return {
      block: { type: 'pages', pages: pages.map(p => ({ widthPt: p.widthPt, heightPt: p.heightPt })), imageType: 'image/png' },
      paths,
    }
  } catch (err) {
    console.error(`[signing] page images for ${sourcePath} failed; using the reading view:`, err)
    await removeSigningPdf(service, paths)
    return { block: null, paths: [] }
  }
}

interface SourceDocument {
  title: string
  totalInclGst: number
  path: string
  sha256: string
  fields: LocatedSignatureField[]
  display: DisplayBlock[]
  /** Everything stored for it, to clean up if it isn't used */
  files: string[]
}

/** Generates the document from the quotes' approved items as they are now, and stores it. */
async function makeSource(
  service: ReturnType<typeof createServiceClient>,
  tenantId: string,
  docType: SigningDocumentType,
  input: { jobId: string; quoteIds: string[] },
  path: string,
): Promise<SourceDocument> {
  let generated
  let located
  try {
    generated = await docType.generate({ supabase: service, tenantId }, { jobId: input.jobId, quoteIds: input.quoteIds })
    located = await locateSignatureFields(new Uint8Array(generated.pdf), docType.fields)
  } catch (err) {
    if (err instanceof QuoteDocumentError) throw new SigningError(err.message, err.status)
    if (err instanceof FieldLocationError) {
      console.error('[signing] field location failed:', err)
      throw new SigningError('The document was generated but its signature boxes could not be found. Please report this.', 500)
    }
    throw err
  }
  await uploadSigningPdf(service, path, located.pdf)
  const pages = await storePageImages(service, path, located.pdf)
  return {
    title: generated.title,
    totalInclGst: Math.round(generated.totalInclGst * 100) / 100,
    path,
    sha256: sha256Hex(located.pdf),
    fields: located.fields,
    display: pages.block ? [pages.block, ...generated.display] : generated.display,
    files: [path, ...pages.paths],
  }
}

const sourceColumns = (s: SourceDocument) => ({
  source_pdf_path: s.path,
  source_pdf_sha256: s.sha256,
  fields: s.fields as unknown as Json,
  display_content: s.display as unknown as Json,
})

/** What the document came to when it was last made (its audit trail), or null. */
async function lastDocumentTotal(service: ReturnType<typeof createServiceClient>, row: SigningRequestRow): Promise<number | null> {
  const { data } = await service
    .from('signing_events').select('metadata')
    .eq('tenant_id', row.tenant_id).eq('request_id', row.id).in('event', ['created', 'resent', 'reminded'])
    .order('created_at', { ascending: false })
  for (const e of data ?? []) {
    const total = (e.metadata as { totalInclGst?: unknown } | null)?.totalInclGst
    if (typeof total === 'number') return total
  }
  return null
}

/**
 * The document for a resend or reminder, made again so it says what's approved
 * now. Refused if the approved total has since gone over the threshold: that
 * work needs a Building Contract, not this authorisation.
 */
async function remakeSource(service: ReturnType<typeof createServiceClient>, row: SigningRequestRow): Promise<SourceDocument | null> {
  const docType = getSigningDocumentType(row.document_type)
  // Older requests may not say which quotes they cover: their document stands
  if (!docType || !row.quote_ids?.length) return null
  const source = await makeSource(
    service, row.tenant_id, docType, { jobId: row.job_id, quoteIds: row.quote_ids },
    sourcePdfPath(row.tenant_id, row.id, randomUUID()),
  )
  if (row.document_type === 'scope_of_works' && source.totalInclGst > BUILDING_CONTRACT_THRESHOLD
    && ((await lastDocumentTotal(service, row)) ?? 0) <= BUILDING_CONTRACT_THRESHOLD) {
    await removeSigningPdf(service, source.files)
    throw new SigningError(
      `The approved total is now $${source.totalInclGst.toLocaleString('en-AU', { minimumFractionDigits: 2 })}, over $${BUILDING_CONTRACT_THRESHOLD.toLocaleString('en-AU')}, so it needs a Building Contract. Cancel this request and send a new one.`,
      409,
    )
  }
  return source
}

export class InHouseSigningProvider implements SigningProvider {
  readonly id = 'in_house'

  async createRequest(actor: SigningActor, input: CreateSigningRequestInput): Promise<SigningRequestSummary> {
    const docType = getSigningDocumentType(input.documentType)
    if (!docType) throw new SigningError('Unknown document type', 400)
    const signer = cleanSigner(input.signer)
    const service = createServiceClient()

    const requestId = randomUUID()
    const source = await makeSource(service, actor.tenantId, docType, input, sourcePdfPath(actor.tenantId, requestId))

    const { data: row, error } = await service
      .from('signing_requests')
      .insert({
        id: requestId,
        tenant_id: actor.tenantId,
        job_id: input.jobId,
        document_type: docType.key,
        document_title: source.title,
        quote_ids: [...new Set(input.quoteIds)],
        provider: this.id,
        status: 'draft',
        signer_name: signer.name,
        signer_email: signer.email,
        signer_phone: signer.phone,
        ...sourceColumns(source),
        reminders_enabled: input.remindersEnabled !== false,
        created_by: actor.userId,
      })
      .select('*')
      .single()
    if (error || !row) {
      await removeSigningPdf(service, source.files)
      throw new SigningError(`Could not save the signing request: ${error?.message ?? 'unknown error'}`, 500)
    }

    await logSigningEvent(service, {
      requestId,
      tenantId: actor.tenantId,
      event: 'created',
      actorId: actor.userId,
      metadata: {
        documentType: docType.key,
        quoteIds: row.quote_ids,
        totalInclGst: source.totalInclGst,
        sourceSha256: source.sha256,
        fields: source.fields.map(f => ({ id: f.id, page: f.signature.page + 1 })),
      },
    })
    return toSigningRequestSummary(row)
  }

  async send(actor: SigningActor, requestId: string, options: SendSigningRequestOptions = {}): Promise<SigningRequestSummary> {
    const service = createServiceClient()
    const row = await persistExpiryIfDue(service, await loadRequestForTenant(service, actor.tenantId, requestId))
    const status = effectiveStatus(row)
    const fresh = options.resend || options.reminder

    if (status === 'signed') throw new SigningError('This document has already been signed', 409)
    if (status === 'revoked') throw new SigningError('This request was cancelled. Create a new one to send it again.', 409)
    if (!fresh && status !== 'draft') throw new SigningError('This request has already been sent. Use Resend.', 409)
    if (fresh && status === 'draft') throw new SigningError('This request hasn’t been sent yet', 409)
    if (!row.signer_email) throw new SigningError('The signer has no email address', 422)

    const { job, tenant } = await loadJobAndTenant(service, actor.tenantId, row.job_id)

    const source = fresh ? await remakeSource(service, row) : null

    // New link: the previous token (if any) stops working as soon as this is saved.
    const token = generateSigningToken()
    const now = new Date()
    const expiresAt = new Date(now.getTime() + DEFAULT_EXPIRY_DAYS * 86400_000).toISOString()
    const nextStatus = row.viewed_at ? 'viewed' : 'sent'
    const previous = {
      token_hash: row.token_hash, expires_at: row.expires_at, status: row.status, sent_at: row.sent_at,
      ...(source ? { source_pdf_path: row.source_pdf_path, source_pdf_sha256: row.source_pdf_sha256, fields: row.fields, display_content: row.display_content, document_title: row.document_title } : {}),
    }

    const { data: updated, error } = await service
      .from('signing_requests')
      .update({
        token_hash: hashSigningToken(token),
        expires_at: expiresAt,
        status: nextStatus,
        sent_at: now.toISOString(),
        ...(source ? { ...sourceColumns(source), document_title: source.title } : {}),
        ...(options.reminder ? { last_reminded_at: now.toISOString(), reminder_count: row.reminder_count + 1 } : {}),
      })
      .eq('id', row.id)
      .eq('tenant_id', actor.tenantId)
      .eq('status', row.status)
      // Never swap the document while a signature is being saved onto it
      .or(`signing_locked_at.is.null,signing_locked_at.lt.${new Date(now.getTime() - SIGNING_LOCK_TIMEOUT_MS).toISOString()}`)
      .select('*')
      .maybeSingle()
    if (source && (error || !updated)) await removeSigningPdf(service, source.files)
    if (error) throw new SigningError(`Could not issue a signing link: ${error.message}`, 500)
    if (!updated) throw new SigningError('This request changed while sending. Refresh and try again.', 409)

    try {
      const sent = await sendSigningRequestEmail(service, {
        request: updated,
        job,
        tenant,
        signingLink: signingLinkFor(token),
        kind: options.reminder ? 'reminder' : options.resend ? 'resend' : 'initial',
        actorId: actor.userId,
        excessInvoice: options.accompanying?.excessInvoice,
      })
      await logSigningEvent(service, {
        requestId: row.id,
        tenantId: actor.tenantId,
        event: options.reminder ? 'reminded' : options.resend ? 'resent' : 'sent',
        actorId: actor.userId,
        metadata: {
          channel: 'email',
          to: updated.signer_email,
          expiresAt,
          gmailId: sent.gmailId,
          ...(source ? { totalInclGst: source.totalInclGst, sourceSha256: source.sha256 } : {}),
          ...(options.accompanying?.excessInvoice ? { excessInvoiceRef: options.accompanying.excessInvoice.ref } : {}),
        },
      })
      return toSigningRequestSummary(updated)
    } catch (err) {
      // Put the request back as it was, so the previous link (if any) keeps working.
      await service
        .from('signing_requests')
        .update({
          ...previous,
          ...(options.reminder ? { last_reminded_at: row.last_reminded_at, reminder_count: row.reminder_count } : {}),
        })
        .eq('id', row.id)
      if (source) await removeSigningPdf(service, source.files)
      await logSigningEvent(service, {
        requestId: row.id,
        tenantId: actor.tenantId,
        event: 'send_failed',
        actorId: actor.userId,
        metadata: { channel: 'email', error: err instanceof Error ? err.message : String(err) },
      })
      console.error(`[signing] sending request ${row.id} failed:`, err)
      if (err instanceof SigningEmailError) throw new SigningError(err.message, 422)
      throw new SigningError('The email could not be sent. Nothing was changed — please try again.', 502)
    }
  }

  async getStatus(actor: SigningActor, requestId: string): Promise<SigningRequestSummary> {
    const service = createServiceClient()
    const row = await persistExpiryIfDue(service, await loadRequestForTenant(service, actor.tenantId, requestId))
    return toSigningRequestSummary(row)
  }

  async getSignedDocument(actor: SigningActor, requestId: string): Promise<SignedDocument | null> {
    const service = createServiceClient()
    const row = await loadRequestForTenant(service, actor.tenantId, requestId)
    if (row.status !== 'signed' || !row.signed_pdf_path) return null
    const { job } = await loadJobAndTenant(service, actor.tenantId, row.job_id)
    const pdf = await downloadSigningPdf(service, row.signed_pdf_path)
    return { pdf, filename: signedFilename(row, job), sha256: row.signed_pdf_sha256 }
  }

  async revoke(actor: SigningActor, requestId: string, reason?: string | null): Promise<SigningRequestSummary> {
    const service = createServiceClient()
    const row = await loadRequestForTenant(service, actor.tenantId, requestId)
    if (row.status === 'signed') throw new SigningError('A signed document can’t be revoked', 409)
    if (row.status === 'revoked') return toSigningRequestSummary(row)

    const { data, error } = await service
      .from('signing_requests')
      .update({
        status: 'revoked',
        revoked_at: new Date().toISOString(),
        revoked_reason: reason?.trim().slice(0, 500) || null,
      })
      .eq('id', row.id)
      .eq('tenant_id', actor.tenantId)
      .neq('status', 'signed')
      .select('*')
      .maybeSingle()
    if (error) throw new SigningError(`Could not revoke: ${error.message}`, 500)
    if (!data) throw new SigningError('This document was signed before it could be revoked', 409)

    await logSigningEvent(service, {
      requestId: row.id,
      tenantId: actor.tenantId,
      event: 'revoked',
      actorId: actor.userId,
      metadata: { reason: data.revoked_reason },
    })
    return toSigningRequestSummary(data)
  }
}
