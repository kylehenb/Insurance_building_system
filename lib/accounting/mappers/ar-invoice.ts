import type { SupabaseClient } from '@supabase/supabase-js'
import type { AccountingInvoice, AccountingContact, AccountingLineItem } from '../types'
import { mapInvoiceTypeToCategory } from '../category-mapper'
import { isAlreadyInvoiced } from '@/lib/invoices/deductions'

interface InvoiceRow {
  id: string
  tenant_id: string
  job_id: string
  invoice_type: string
  direction: string
  invoice_ref: string
  status: string
  amount_ex_gst: number
  gst: number
  amount_inc_gst: number
  markup_pct: number | null
  issued_date: string
  paid_date: string | null
  trade_invoice_number: string | null
}

interface LineItemRow {
  id: string
  tenant_id: string
  invoice_id: string
  description: string
  quantity: number
  unit_price: number
  line_total: number
  completed: boolean | null
}

interface JobRow {
  id: string
  tenant_id: string
  client_id: string
  insured_name: string | null
  insured_email: string | null
  insured_phone: string | null
  homeowner_accounting_contact_id: string | null
}

interface ClientRow {
  id: string
  tenant_id: string
  name: string
  submission_email: string | null
  contact_phone: string | null
  abn: string | null
  accounting_contact_id: string | null
}

interface TenantRow {
  id: string
  invoice_payment_terms: number | null
}

interface AccountMapRow {
  accounting_account_id: string
  accounting_account_name: string
}

export async function mapIrcInvoiceToAccounting(
  supabase: SupabaseClient,
  tenantId: string,
  invoiceId: string
): Promise<{
  invoice: AccountingInvoice
  contact: AccountingContact
  contactSourceId: string
  contactSourceType: 'client' | 'job_homeowner'
}> {
  // 1. Fetch invoice
  const { data: invoiceData, error: invoiceError } = await supabase
    .from('invoices')
    .select('*')
    .eq('id', invoiceId)
    .eq('tenant_id', tenantId)
    .single()

  if (invoiceError || !invoiceData) {
    throw new Error(`Invoice not found: ${invoiceError?.message}`)
  }

  const invoice = invoiceData as InvoiceRow

  // 2. Fetch line items
  const { data: lineItemsData, error: lineItemsError } = await supabase
    .from('invoice_line_items')
    .select('*')
    .eq('invoice_id', invoiceId)
    .eq('tenant_id', tenantId)

  if (lineItemsError) {
    throw new Error(`Failed to fetch line items: ${lineItemsError.message}`)
  }

  const lineItems = (lineItemsData ?? [] as LineItemRow[]).filter(
    (item) => item.completed !== false
  ) as LineItemRow[]

  // 3. Fetch job
  const { data: jobData, error: jobError } = await supabase
    .from('jobs')
    .select('*')
    .eq('id', invoice.job_id)
    .eq('tenant_id', tenantId)
    .single()

  if (jobError || !jobData) {
    throw new Error(`Job not found: ${jobError?.message}`)
  }

  const job = jobData as JobRow

  // 4. Determine contact source
  const isExcessType =
    invoice.invoice_type === 'excess' || invoice.invoice_type === 'excess_recovery'

  let contact: AccountingContact
  let contactSourceId: string
  let contactSourceType: 'client' | 'job_homeowner'

  const hasClient = job.client_id && job.client_id !== 'null'

  if (isExcessType || !hasClient) {
    // Use homeowner (insured) as contact — either excess invoice or private/no-client job
    contactSourceType = 'job_homeowner'
    contactSourceId = job.id
    contact = {
      displayName: job.insured_name ?? 'Private Client',
      email: job.insured_email ?? null,
      phone: job.insured_phone ?? null,
      companyName: null,
      abn: null,
      isVendor: false,
      existingAccountingId: job.homeowner_accounting_contact_id ?? null,
    }
  } else {
    // Use insurer client as contact
    contactSourceType = 'client'
    contactSourceId = job.client_id

    const { data: clientData, error: clientError } = await supabase
      .from('clients')
      .select('*')
      .eq('id', job.client_id)
      .eq('tenant_id', tenantId)
      .single()

    if (clientError || !clientData) {
      throw new Error(`Client not found: ${clientError?.message}`)
    }

    const client = clientData as ClientRow
    contact = {
      displayName: client.name,
      email: client.submission_email ?? null,
      phone: client.contact_phone ?? null,
      companyName: client.name,
      abn: client.abn ?? null,
      isVendor: false,
      existingAccountingId: client.accounting_contact_id ?? null,
    }
  }

  // 5. Fetch tenant for payment terms
  const { data: tenantData, error: tenantError } = await supabase
    .from('tenants')
    .select('id, invoice_payment_terms')
    .eq('id', tenantId)
    .single()

  if (tenantError) {
    console.warn(
      `[ar-invoice] Failed to fetch tenant payment terms for tenant ${tenantId}:`,
      tenantError.message
    )
  }

  const tenant = tenantData as TenantRow | null
  const paymentTermsDays = tenant?.invoice_payment_terms ?? 14

  // 6. Calculate due date
  const issuedDate = invoice.issued_date
    ? new Date(invoice.issued_date)
    : new Date()
  const dueDate = new Date(issuedDate)
  dueDate.setDate(dueDate.getDate() + paymentTermsDays)
  const dueDateStr = dueDate.toISOString().split('T')[0]

  // 7. Look up account map and build line items
  const category = mapInvoiceTypeToCategory(invoice.invoice_type)

  const { data: accountMapData } = await supabase
    .from('accounting_account_map')
    .select('accounting_account_id, accounting_account_name')
    .eq('tenant_id', tenantId)
    .eq('irc_category', category)
    .single()

  const accountMap = accountMapData as AccountMapRow | null
  const defaultAccountId = accountMap?.accounting_account_id ?? '1'
  const defaultAccountName = accountMap?.accounting_account_name ?? 'Income'

  const mappedLineItems: AccountingLineItem[] = lineItems.map((item) => {
    console.log(
      `[ar-invoice] raw line item — unit_price=${item.unit_price} quantity=${item.quantity} line_total=${item.line_total} desc="${item.description}"`
    )
    return {
      description: item.description,
      quantity: item.quantity,
      unitPrice: item.unit_price,
      lineTotal: item.line_total,
      accountId: defaultAccountId,
      accountName: defaultAccountName,
      taxCode: 'GST',
    }
  })

  const lineSubtotal = lineItems.reduce((sum, item) => sum + (item.line_total ?? 0), 0)
  const markupPct = invoice.markup_pct ?? 0
  const margin = Math.round(lineSubtotal * markupPct * 100) / 100

  console.log(
    `[ar-invoice] markup_pct=${markupPct} lineSubtotal=${lineSubtotal} margin=${margin} amount_ex_gst=${invoice.amount_ex_gst}`
  )

  if (margin > 0) {
    mappedLineItems.push({
      description: 'IRC Builders Margin',
      quantity: 1,
      unitPrice: margin,
      lineTotal: margin,
      accountId: defaultAccountId,
      accountName: defaultAccountName,
      taxCode: 'GST',
    })
  }

  const totalLineAmounts = mappedLineItems.reduce((sum, item) => sum + item.lineTotal, 0)
  const roundedTotal = Math.round(totalLineAmounts * 100) / 100
  if (Math.abs(roundedTotal - invoice.amount_ex_gst) > 0.01) {
    throw new Error(
      `[ar-invoice] Line total mismatch: sum of lines=${roundedTotal} but invoice.amount_ex_gst=${invoice.amount_ex_gst} (diff=${Math.abs(roundedTotal - invoice.amount_ex_gst).toFixed(4)}). Aborting QBO sync to prevent mismatched totals.`
    )
  }

  // A balance invoice lists all the works, less what earlier invoices billed.
  // Those are in the accounting system already, so they go as negative lines
  // here, or the same work would be counted as income twice.
  const { data: deductionsData, error: deductionsError } = await supabase
    .from('invoice_deductions')
    .select('description, amount_inc_gst')
    .eq('invoice_id', invoiceId)
    .eq('tenant_id', tenantId)
  if (deductionsError) throw new Error(`Failed to fetch deductions: ${deductionsError.message}`)

  let amountExGst = invoice.amount_ex_gst
  for (const d of (deductionsData ?? []) as { description: string | null; amount_inc_gst: number | null }[]) {
    if (!isAlreadyInvoiced(d.description) || !d.amount_inc_gst) continue
    const exGst = Math.round((d.amount_inc_gst / 1.1) * 100) / 100
    amountExGst = Math.round((amountExGst - exGst) * 100) / 100
    mappedLineItems.push({
      description: d.description!,
      quantity: 1,
      unitPrice: -exGst,
      lineTotal: -exGst,
      accountId: defaultAccountId,
      accountName: defaultAccountName,
      taxCode: 'GST',
    })
  }

  const accountingInvoice: AccountingInvoice = {
    ircInvoiceRef: invoice.invoice_ref,
    issuedDate: invoice.issued_date ?? new Date().toISOString().split('T')[0],
    dueDate: dueDateStr,
    lineItems: mappedLineItems,
    amountExGst,
    gst: amountExGst === invoice.amount_ex_gst ? invoice.gst : Math.round(amountExGst * 10) / 100,
    amountIncGst: invoice.amount_inc_gst,
    currency: 'AUD',
  }

  return {
    invoice: accountingInvoice,
    contact,
    contactSourceId,
    contactSourceType,
  }
}
