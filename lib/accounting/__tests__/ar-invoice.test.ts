import { describe, it, expect } from 'vitest'
import { mapIrcInvoiceToAccounting } from '../mappers/ar-invoice'

const tables: Record<string, unknown> = {
  invoices: { id: 'i1', job_id: 'j1', invoice_type: 'quoted_amounts', invoice_ref: 'INV-2', amount_ex_gst: 1800, gst: 180, amount_inc_gst: 660, markup_pct: 0.2, issued_date: '2026-12-01' },
  invoice_line_items: [{ description: 'Works', quantity: 1, unit_price: 1500, line_total: 1500, completed: true }],
  invoice_deductions: [
    { description: 'Policy Excess Payment Received', amount_inc_gst: 500 },
    { description: 'Already invoiced — INV-1', amount_inc_gst: 820 },
  ],
  jobs: { id: 'j1', client_id: 'c1' }, clients: { id: 'c1', name: 'Allianz' }, tenants: { invoice_payment_terms: 14 }, accounting_account_map: null,
}
const supabase = { from: (t: string) => {
  const result = { data: tables[t], error: null }
  const b: Record<string, unknown> = { select: () => b, eq: () => b, single: async () => result, then: (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok) }
  return b
} } as never

describe('mapIrcInvoiceToAccounting', () => {
  it('takes off what an earlier invoice already put in the accounting system', async () => {
    const { invoice } = await mapIrcInvoiceToAccounting(supabase, 't1', 'i1')
    expect(invoice.lineItems.map(l => [l.description, l.lineTotal])).toEqual([['Works', 1500], ['IRC Builders Margin', 300], ['Already invoiced — INV-1', -745.45]])
    expect(invoice.amountExGst).toBe(1054.55)
    expect(invoice.gst).toBe(105.46)
  })
})
