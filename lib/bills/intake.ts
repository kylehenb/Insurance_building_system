import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { logError } from '@/lib/health/errors'
import { recordSystemEvent } from '@/lib/activity/log'
import { billFiles, BillReadError, mightHoldBill, readBillFile, type BillEmail, type BillReading } from './read'
import { matchBill, type MatchResult } from './match'
import { payBy } from './dates'
import { refreshFlags, refreshRelated } from './checks'
import { proposeFromBill } from './bank-changes'
import { tryAutoApprove } from './auto-approve'
import { intakeStatement, looksLikeStatement } from './statements'
import type { Bill, BillKind, BillStatus } from './types'

// Incoming invoices, from the email they came in (tech spec §28.1). Called
// for every inbound email the Gmail webhook saves; most aren't invoices and
// cost nothing (mightHoldBill is a plain check). An invoice becomes a bill:
// read, matched to its trade, job and work order, checked, its bank details
// proposed for the trade if it has none, and its work order marked as
// invoiced. A failure never drops it — an invoice that can't be read is
// still saved, flagged, for the owner to fill in.

export interface IntakeEmail extends BillEmail {
  communicationId: string | null
  gmailMessageId: string | null
  receivedAt: string | null
}

export interface IntakeFile {
  filename: string
  mimeType: string
  /** Standard base64, as the Gmail helpers give it */
  data: string
  /** Where uploadAttachments stored it */
  storagePath: string | null
}

export interface IntakeResult {
  billIds: string[]
  skipped: { filename: string; reason: string }[]
}

async function senderIsTrade(db: SupabaseClient, tenantId: string, fromEmail: string): Promise<boolean> {
  const email = fromEmail.trim().toLowerCase()
  if (!email) return false
  const like = `%${email.replace(/[%_]/g, '')}%`
  const found = await Promise.all(['contact_email', 'accounts_email'].map(column =>
    db.from('trades').select('id').eq('tenant_id', tenantId).ilike(column, like).limit(1)))
  return found.some(({ data }) => (data ?? []).length > 0)
}

async function senderHasBills(db: SupabaseClient, tenantId: string, fromEmail: string): Promise<boolean> {
  const email = fromEmail.trim().toLowerCase()
  if (!email) return false
  const { data } = await db.from('bills').select('id').eq('tenant_id', tenantId).ilike('from_email', email.replace(/[%_]/g, '')).limit(1)
  return (data ?? []).length > 0
}

/** The status a newly read bill starts in */
export function startingStatus(match: Pick<MatchResult, 'jobId' | 'workOrderId' | 'tradeId' | 'candidates'>): BillStatus {
  if (!match.jobId) return 'needs_matching'
  if (match.tradeId && !match.workOrderId && match.candidates.length > 1) return 'needs_matching'
  return 'received'
}

function rowFromReading(reading: BillReading, match: MatchResult, email: IntakeEmail, file: IntakeFile | null, hash: string | null, receivedAt: string) {
  const kind: BillKind = reading.kind === 'final' && !match.tradeId && !match.workOrderId && reading.supplier_name ? 'supplier' : reading.kind
  return {
    job_id: match.jobId,
    work_order_id: match.workOrderId,
    trade_id: match.tradeId,
    supplier_name: reading.supplier_name ?? email.fromName ?? null,
    from_email: email.fromEmail || null,
    kind,
    invoice_number: reading.invoice_number,
    invoice_date: reading.invoice_date,
    stated_due_date: reading.due_date,
    received_at: receivedAt,
    pay_by: payBy(receivedAt, kind),
    abn: reading.abn,
    amount_ex_gst: reading.amount_ex_gst,
    gst: reading.gst,
    amount_inc_gst: reading.amount_inc_gst,
    bank_bsb: reading.bsb,
    bank_account_number: reading.account_number,
    bank_account_name: reading.account_name,
    reference_text: reading.references.join(', ') || null,
    site_address: reading.site_address,
    description: reading.description,
    lines: reading.lines,
    status: startingStatus(match),
    match_candidates: match.candidates,
    match_source: match.source,
    ai_reading: { ...reading, match: { trade_id: match.tradeId, job_id: match.jobId, work_order_id: match.workOrderId, source: match.source } },
    read_status: 'read' as const,
    flags: [],
    on_hold: false,
    communication_id: email.communicationId,
    gmail_message_id: email.gmailMessageId,
    pdf_storage_path: file?.storagePath ?? null,
    pdf_filename: file?.filename ?? null,
    pdf_hash: hash,
  }
}

/** After a bill is saved: checks, related bills, bank proposal, work order, the job's feed, the email's job */
export async function afterSave(db: SupabaseClient, bill: Bill): Promise<void> {
  await refreshFlags(db, bill)
  await refreshRelated(db, bill)
  if (bill.bank_bsb && bill.bank_account_number) await proposeFromBill(db, bill)
  if (bill.work_order_id && bill.kind === 'final') {
    await db.from('work_orders').update({ status: 'invoice_received' }).eq('tenant_id', bill.tenant_id).eq('id', bill.work_order_id).in('status', ['pending', 'engaged', 'works_complete'])
  }
  if (bill.job_id) {
    if (bill.communication_id) {
      // An email nobody had filed goes on the bill's job
      await db.from('communications').update({ job_id: bill.job_id, source: 'auto_linked' }).eq('tenant_id', bill.tenant_id).eq('id', bill.communication_id).is('job_id', null)
    }
    const amount = bill.amount_inc_gst != null ? ` for $${Number(bill.amount_inc_gst).toLocaleString('en-AU', { minimumFractionDigits: 2 })}` : ''
    await recordSystemEvent({
      tenantId: bill.tenant_id, jobId: bill.job_id, event: 'bill.received',
      summary: `${bill.kind === 'deposit' ? 'Deposit invoice' : 'Invoice'} ${bill.invoice_number ?? ''} received from ${bill.supplier_name ?? 'a trade'}${amount}`.replace(/\s+/g, ' '),
      facts: { bill_id: bill.id, work_order_id: bill.work_order_id, kind: bill.kind },
    })
  }
}

/**
 * Reads an inbound email's attachments for invoices and saves each one as a
 * bill. Never throws: the webhook carries on whatever happens here.
 */
export async function intakeBillsFromEmail(
  db: SupabaseClient,
  tenantId: string,
  email: IntakeEmail,
  files: IntakeFile[],
  threadJobId: string | null,
  /** force: the owner added it as an invoice (an upload) — keep it whatever the reading says */
  opts: { force?: boolean } = {},
): Promise<IntakeResult> {
  const result: IntakeResult = { billIds: [], skipped: [] }
  try {
    let candidates = billFiles(files).filter(f => f.data)
    if (!candidates.length) return result
    const fromTrade = opts.force ? true : await senderIsTrade(db, tenantId, email.fromEmail)

    // A statement of account (§28.11) from a trade, or from a supplier who has sent invoices before
    // (never a bank's or a utility's): read and checked against the bills, not saved as one
    const statements = opts.force ? [] : candidates.filter(f => looksLikeStatement(email, f))
    if (statements.length && (fromTrade || await senderHasBills(db, tenantId, email.fromEmail))) {
      for (const f of statements.slice(0, 2)) {
        const saved = await intakeStatement(db, tenantId, {
          email: { ...email, communicationId: email.communicationId, gmailMessageId: email.gmailMessageId },
          file: { filename: f.filename, mimeType: f.mimeType, data: Buffer.from(f.data, 'base64'), storagePath: f.storagePath },
        })
        if (saved) result.skipped.push({ filename: f.filename, reason: 'statement' })
      }
      candidates = candidates.filter(f => !result.skipped.some(s => s.filename === f.filename && s.reason === 'statement'))
      if (!candidates.length) return result
    }
    if (!opts.force && !mightHoldBill(email, candidates, fromTrade)) return result
    const receivedAt = email.receivedAt && !Number.isNaN(Date.parse(email.receivedAt)) ? new Date(email.receivedAt).toISOString() : new Date().toISOString()

    for (const file of candidates.slice(0, 5)) {
      const bytes = Buffer.from(file.data, 'base64')
      const hash = createHash('sha256').update(bytes).digest('hex')
      if (file.storagePath) {
        const { data: existing } = await db.from('bills').select('id').eq('tenant_id', tenantId).eq('pdf_storage_path', file.storagePath).maybeSingle()
        if (existing) { result.skipped.push({ filename: file.filename, reason: 'already saved' }); continue }
      }
      let reading: BillReading | null = null
      try {
        reading = await readBillFile(db, tenantId, { filename: file.filename, mimeType: file.mimeType, data: bytes }, email)
      } catch (err) {
        if (!(err instanceof BillReadError)) throw err
        await logError('bills-read', err.cause ?? err, { tenantId, detail: { filename: file.filename, communication_id: email.communicationId } })
        // Only keep an unreadable file when it's plainly an invoice
        if (!opts.force && !/invoice|inv\b|deposit|claim/i.test(`${file.filename} ${email.subject}`)) { result.skipped.push({ filename: file.filename, reason: 'unreadable' }); continue }
      }
      if (reading && !reading.is_invoice && !opts.force) { result.skipped.push({ filename: file.filename, reason: reading.reason ?? 'not an invoice' }); continue }

      const blank: BillReading = { is_invoice: true, reason: null, kind: 'final', supplier_name: email.fromName ?? null, abn: null, invoice_number: null, invoice_date: null, due_date: null, amount_ex_gst: null, gst: null, amount_inc_gst: null, bsb: null, account_number: null, account_name: null, references: [], site_address: null, description: null, lines: [], less_paid: null }
      const used = reading ?? blank
      const match = await matchBill(db, tenantId, { reading: used, fromEmail: email.fromEmail, threadJobId, text: `${email.subject}\n${email.bodyText.slice(0, 4000)}\n${file.filename}` })
      const row = { ...rowFromReading(used, match, email, file, hash, receivedAt), tenant_id: tenantId, ...(reading ? {} : { read_status: 'failed' as const, ai_reading: null }) }
      const { data: saved, error } = await db.from('bills').insert(row).select('*').single()
      if (error || !saved) {
        // The unique index: another run saved it first
        if (error?.code === '23505') { result.skipped.push({ filename: file.filename, reason: 'already saved' }); continue }
        await logError('bills-intake', error ?? new Error('Bill not saved'), { tenantId, detail: { filename: file.filename, communication_id: email.communicationId } })
        continue
      }
      await afterSave(db, saved as Bill)
      // A trade switched to auto-approve, and nothing to look at: it approves itself (§28.10)
      if (!opts.force) await tryAutoApprove(db, saved as Bill)
      result.billIds.push((saved as Bill).id)
    }
  } catch (err) {
    await logError('bills-intake', err, { tenantId, detail: { communication_id: email.communicationId } })
  }
  return result
}

/**
 * For the Gmail webhook and email filing: an inbound email just saved on the
 * comms log (with its attachments stored) is read for invoices. Never throws.
 */
export async function intakeFromInboundEmail(
  db: SupabaseClient,
  tenantId: string,
  communicationId: string,
  msg: { subject: string; fromEmail: string; fromName?: string | null; bodyText: string; gmailMessageId?: string | null; receivedAt?: string | null; attachments: { filename: string; mimeType: string; data: string }[] },
  stored: { filename: string; storage_path: string }[],
  threadJobId: string | null,
): Promise<IntakeResult> {
  if (!msg.attachments.length) return { billIds: [], skipped: [] }
  const used = new Set<string>()
  const files: IntakeFile[] = msg.attachments.map(a => {
    const s = stored.find(x => x.filename === a.filename && !used.has(x.storage_path))
    if (s) used.add(s.storage_path)
    return { filename: a.filename, mimeType: a.mimeType, data: a.data, storagePath: s?.storage_path ?? null }
  })
  return intakeBillsFromEmail(db, tenantId, {
    communicationId, gmailMessageId: msg.gmailMessageId ?? null, receivedAt: msg.receivedAt ?? null,
    subject: msg.subject, fromEmail: msg.fromEmail, fromName: msg.fromName ?? null, bodyText: msg.bodyText,
  }, files, threadJobId)
}
