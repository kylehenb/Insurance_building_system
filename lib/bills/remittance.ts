import type { SupabaseClient } from '@supabase/supabase-js'
import { getGmailClient } from '@/lib/gmail/client'
import { buildEmailRaw } from '@/lib/email/build-raw'
import { composeStandardEmail } from '@/lib/email/compose'
import { recordSent } from '@/lib/mail/sent-by'
import { renderHtmlToPdf } from '@/lib/pdf/render-html-to-pdf'
import { logError } from '@/lib/health/errors'
import { maskAccount, formatBsb } from './bank'
import { getRun, remittanceTo, RunError, type RunDetail } from './runs'
import { payableAmount } from './types'

// Remittance advice (tech spec §28.9): once a run is paid, each trade gets an
// email (to its accounts email, or its main one when it has none) from the
// office mailbox with a PDF — the invoices paid, the jobs, the
// amounts, the total, the day and the account it went to (masked). Each send
// is claimed first ('sending'), so a double click can't email a trade twice;
// the email is kept on the communications log like any other sent email.

const FALLBACK_FROM = 'office@insurancerepairco.com.au'

type Line = RunDetail['lines'][number]
interface TenantRow {
  name: string; trading_name: string | null; abn: string | null; address: string | null; contact_email: string | null; accounts_email: string | null
  contact_phone: string | null; email_signature: string | null; email_signature_image_path: string | null
  email_signature_image_width: number | null; email_signature_image_height: number | null
}

const money = (n: number) => `$${n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const esc = (s: string | null | undefined) => (s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
const longDate = (iso: string) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-AU', { timeZone: 'UTC', day: 'numeric', month: 'long', year: 'numeric' })

/** The remittance PDF's page. Exported for tests. */
export function remittanceHtml(tenant: Pick<TenantRow, 'name' | 'trading_name' | 'abn' | 'address' | 'contact_email' | 'contact_phone'>, runNumber: number, paidDate: string, line: Pick<Line, 'trade_name' | 'account_name' | 'bsb' | 'account_number' | 'amount' | 'lodgement_ref' | 'bills'>): string {
  const company = tenant.trading_name || tenant.name
  const rows = line.bills.map(b => `
    <tr>
      <td>${esc(b.invoice_number) || '—'}</td>
      <td>${b.invoice_date ? esc(longDate(b.invoice_date)) : '—'}</td>
      <td>${esc(b.job_number) || '—'}${b.address ? `<div class="sub">${esc(b.address)}</div>` : ''}</td>
      <td class="r">${money(payableAmount(b))}</td>
    </tr>`).join('')
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    body { font-family: Helvetica, Arial, sans-serif; color: #1a1a1a; font-size: 12px; }
    h1 { font-size: 22px; margin: 0 0 4px; }
    .muted, .sub { color: #666; }
    .sub { font-size: 10.5px; }
    .head { display: flex; justify-content: space-between; border-bottom: 2px solid #1a1a1a; padding-bottom: 12px; margin-bottom: 18px; }
    .grid { display: flex; gap: 40px; margin-bottom: 18px; }
    .grid div b { display: block; font-size: 10px; text-transform: uppercase; color: #666; letter-spacing: .4px; margin-bottom: 2px; }
    table { width: 100%; border-collapse: collapse; }
    th { text-align: left; font-size: 10px; text-transform: uppercase; color: #666; border-bottom: 1px solid #ccc; padding: 6px 4px; }
    td { border-bottom: 0.5px solid #e5e5e5; padding: 7px 4px; vertical-align: top; }
    .r { text-align: right; }
    .total td { border-bottom: none; font-weight: 700; font-size: 13px; padding-top: 10px; }
  </style></head><body>
    <div class="head">
      <div><h1>Remittance advice</h1><div class="muted">Payment ${runNumber} · ${esc(longDate(paidDate))}</div></div>
      <div style="text-align:right"><b>${esc(company)}</b>${tenant.abn ? `<div class="muted">ABN ${esc(tenant.abn)}</div>` : ''}${tenant.address ? `<div class="muted">${esc(tenant.address)}</div>` : ''}${tenant.contact_email ? `<div class="muted">${esc(tenant.contact_email)}</div>` : ''}${tenant.contact_phone ? `<div class="muted">${esc(tenant.contact_phone)}</div>` : ''}</div>
    </div>
    <div class="grid">
      <div><b>Paid to</b>${esc(line.trade_name || line.account_name)}</div>
      <div><b>Account</b>BSB ${esc(formatBsb(line.bsb))} · ${esc(maskAccount(line.account_number))}</div>
      <div><b>Reference</b>${esc(line.lodgement_ref)}</div>
      <div><b>Amount</b>${money(Number(line.amount))}</div>
    </div>
    <table>
      <thead><tr><th>Invoice</th><th>Dated</th><th>Job</th><th class="r">Paid (inc GST)</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr class="total"><td colspan="3">Total paid</td><td class="r">${money(Number(line.amount))}</td></tr></tfoot>
    </table>
    <p class="muted" style="margin-top:24px">Paid by direct credit. Please allow a business day for it to reach your account.</p>
  </body></html>`
}

/** The email's words. Exported for tests. */
export function remittanceEmail(line: Pick<Line, 'trade_name' | 'amount' | 'bills'>, runNumber: number, paidDate: string, contact: string | null): { subject: string; body: string } {
  const invoices = line.bills.map(b => b.invoice_number ? `#${b.invoice_number}` : null).filter(Boolean)
  const what = invoices.length === 1 ? `invoice ${invoices[0]}` : invoices.length ? `invoices ${invoices.join(', ')}` : `${line.bills.length} invoice${line.bills.length === 1 ? '' : 's'}`
  return {
    subject: `Remittance advice — payment ${runNumber}${invoices.length === 1 ? `, invoice ${invoices[0]}` : ''}`,
    body: [
      `Hi ${contact?.trim().split(/\s+/)[0] || line.trade_name || 'there'},`,
      '',
      `We've paid ${money(Number(line.amount))} to your account on ${longDate(paidDate)} for ${what}. The remittance advice is attached.`,
      '',
      'Thanks,',
    ].join('\n'),
  }
}

export interface RemittanceResult { line_id: string; trade_name: string | null; status: 'sent' | 'failed' | 'no_email' | 'skipped'; error?: string }

async function sendOne(db: SupabaseClient, tenantId: string, userId: string, detail: RunDetail, line: Line, tenant: TenantRow, contact: { email: string | null; name: string | null }): Promise<RemittanceResult> {
  const base = { line_id: line.id, trade_name: line.trade_name }
  if (line.remittance_status === 'sent' || line.remittance_status === 'sending') return { ...base, status: 'skipped' }
  const to = contact.email
  if (!to) {
    await db.from('payment_run_lines').update({ remittance_status: 'no_email', remittance_error: 'The trade has no email address.' }).eq('tenant_id', tenantId).eq('id', line.id)
    return { ...base, status: 'no_email', error: 'No email address for the trade.' }
  }
  // Claim it, so it's only sent once
  const { data: claimed } = await db.from('payment_run_lines').update({ remittance_status: 'sending', remittance_error: null })
    .eq('tenant_id', tenantId).eq('id', line.id).in('remittance_status', ['not_sent', 'failed', 'no_email']).select('id')
  if (!((claimed ?? []) as unknown[]).length) return { ...base, status: 'skipped' }

  const { run } = detail
  const paidDate = run.paid_at ?? run.pay_date
  try {
    const pdf = await renderHtmlToPdf(remittanceHtml(tenant, run.run_number, paidDate, line))
    const filename = `Remittance ${run.run_number} - ${(line.trade_name ?? 'trade').replace(/[^\w ,.-]/g, '')}.pdf`
    const { subject, body } = remittanceEmail(line, run.run_number, paidDate, contact.name)
    const { html, text } = composeStandardEmail(body, tenant)
    const fromEmail = tenant.accounts_email || tenant.contact_email || FALLBACK_FROM
    const raw = buildEmailRaw({ from: fromEmail, fromName: tenant.trading_name || tenant.name, to, subject, body: text, html, attachments: [{ filename, mimeType: 'application/pdf', content: pdf }] })
    const res = await getGmailClient().users.messages.send({ userId: 'me', requestBody: { raw } })
    const gmailId = res.data.id ?? null
    const threadId = res.data.threadId ?? null
    await recordSent(db, tenantId, gmailId, threadId, userId)
    if (gmailId) await db.from('processed_gmail_messages').upsert({ message_id: gmailId, processed_at: new Date().toISOString() }, { onConflict: 'message_id', ignoreDuplicates: true })

    // A copy on the communications log, on the job when all the invoices are one job's
    const communicationId = crypto.randomUUID()
    const storagePath = `tenants/${tenantId}/comms/${communicationId}/${filename.replace(/[^\w.,\- ]/g, '_')}`
    const { error: upErr } = await db.storage.from('job-files').upload(storagePath, pdf, { contentType: 'application/pdf' })
    const jobIds = [...new Set(line.bills.map(b => b.job_id).filter(Boolean))]
    const { error: commErr } = await db.from('communications').insert({
      id: communicationId, tenant_id: tenantId, job_id: jobIds.length === 1 ? jobIds[0] : null, type: 'email', direction: 'outbound', contact_type: 'trade',
      subject, content: text, body_text: text, from_email: fromEmail, to_email: to, thread_id: threadId, gmail_message_id: gmailId, created_by: userId,
      attachments: [{ filename, storage_path: upErr ? null : storagePath, mime_type: 'application/pdf', size_bytes: pdf.length }], source: 'remittance',
    })
    if (commErr) await logError('bills-remittance', commErr, { tenantId, detail: { line_id: line.id, step: 'log' } })
    await db.from('payment_run_lines').update({ remittance_status: 'sent', remittance_sent_at: new Date().toISOString(), remittance_communication_id: commErr ? null : communicationId })
      .eq('tenant_id', tenantId).eq('id', line.id)
    return { ...base, status: 'sent' }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await db.from('payment_run_lines').update({ remittance_status: 'failed', remittance_error: message.slice(0, 500) }).eq('tenant_id', tenantId).eq('id', line.id)
    await logError('bills-remittance', err, { tenantId, detail: { line_id: line.id } })
    return { ...base, status: 'failed', error: message }
  }
}

/** Send the run's remittances: every trade not sent yet, or just one line */
export async function sendRemittances(db: SupabaseClient, p: { tenantId: string; userId: string; runId: string; lineId?: string | null }): Promise<RemittanceResult[]> {
  const detail = await getRun(db, p.tenantId, p.runId)
  if (detail.run.status !== 'paid') throw new RunError('Mark the run paid first — remittances go once the money has.')
  const lines = detail.lines.filter(l => !p.lineId || l.id === p.lineId)
  if (!lines.length) throw new RunError('That payment isn\'t in the run.', 404)
  const [{ data: tenant }, { data: trades }] = await Promise.all([
    db.from('tenants').select('*').eq('id', p.tenantId).maybeSingle(),
    db.from('trades').select('id, contact_email, accounts_email, primary_contact').eq('tenant_id', p.tenantId).in('id', lines.map(l => l.trade_id)),
  ])
  if (!tenant) throw new RunError('The company wasn\'t found.', 404)
  const contactOf = new Map(((trades ?? []) as { id: string; contact_email: string | null; accounts_email: string | null; primary_contact: string | null }[]).map(t => [t.id, { email: remittanceTo(t) || null, name: t.primary_contact }]))
  const out: RemittanceResult[] = []
  for (const line of lines) out.push(await sendOne(db, p.tenantId, p.userId, detail, line, tenant as TenantRow, contactOf.get(line.trade_id) ?? { email: null, name: null }))
  return out
}
