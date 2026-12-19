import { describe, it, expect } from 'vitest'
import { jobCostsFrom, type CostRows } from '../costs'
import { variationNote } from '../variation'

// Job costs and margin (§28.7) and the variation to-do's words.

const wo = (id: string, agreed: number | null, extra: Record<string, unknown> = {}) =>
  ({ id, tenant_id: 't1', job_id: 'j1', trade_name: id === 'w1' ? 'Plumber' : 'Painter', work_order_ref: `WO-${id}`, agreed_amount: agreed, status: 'engaged', notes: null, ...extra }) as unknown as CostRows['workOrders'][number]

const rows = (over: Partial<CostRows> = {}): CostRows => ({
  jobId: 'j1',
  quotes: [
    { status: 'approved', approved_amount: 11000, total_amount: null, gst_pct: 0.1, is_active_version: true },
    { status: 'draft', approved_amount: 5500, total_amount: null, gst_pct: 0.1, is_active_version: true },
    { status: 'approved', approved_amount: 2200, total_amount: null, gst_pct: 0.1, is_active_version: false },
  ],
  invoices: [
    { status: 'sent', direction: 'outbound', amount_ex_gst: 6000, amount_inc_gst: 6600, gst: 600, paid_date: null },
    { status: 'paid', direction: 'outbound', amount_ex_gst: 2000, amount_inc_gst: 2200, gst: 200, paid_date: '2026-12-01' },
    { status: 'draft', direction: 'outbound', amount_ex_gst: 500, amount_inc_gst: 550, gst: 50, paid_date: null },
    { status: 'voided', direction: 'outbound', amount_ex_gst: 9999, amount_inc_gst: null, gst: null, paid_date: null },
    { status: 'received', direction: 'inbound', amount_ex_gst: 777, amount_inc_gst: null, gst: null, paid_date: null },
  ],
  workOrders: [wo('w1', 3000), wo('w2', 2000), wo('w3', 1500, { status: 'cancelled' })],
  scopeItems: [],
  bills: [
    { work_order_id: 'w1', status: 'paid', kind: 'deposit', amount_ex_gst: 1000, gst: 100, amount_inc_gst: 1100, amount_to_pay: null },
    { work_order_id: 'w1', status: 'approved', kind: 'final', amount_ex_gst: 2500, gst: 250, amount_inc_gst: 2750, amount_to_pay: null },
    { work_order_id: 'w2', status: 'rejected', kind: 'final', amount_ex_gst: 9000, gst: 900, amount_inc_gst: 9900, amount_to_pay: null },
    { work_order_id: 'w2', status: 'received', kind: 'final', amount_ex_gst: 1800, gst: 180, amount_inc_gst: 1980, amount_to_pay: null },
    { work_order_id: null, status: 'approved', kind: 'supplier', amount_ex_gst: 300, gst: 30, amount_inc_gst: 330, amount_to_pay: null },
  ],
  ...over,
})

describe('jobCostsFrom', () => {
  it('adds up money in from the live approved quote and sent invoices, before GST', () => {
    const c = jobCostsFrom(rows())
    expect(c.money_in).toEqual({ quoted: 10000, invoiced: 8000, paid: 2000, draft: 500 })
  })

  it('compares each work order\'s bills (not declined) with its allocation, and leaves cancelled ones out', () => {
    const c = jobCostsFrom(rows())
    expect(c.work_orders.map(w => w.work_order_id)).toEqual(['w1', 'w2'])
    expect(c.work_orders[0]).toMatchObject({ allocation: 3000, invoiced: 3500, approved: 3500, paid: 1000, difference: -500, final_in: true, bill_count: 2 })
    expect(c.work_orders[1]).toMatchObject({ allocation: 2000, invoiced: 1800, approved: 0, difference: 200, bill_count: 1 })
    expect(c.over).toEqual([{ work_order_ref: 'WO-w1', trade_name: 'Plumber', by: 500 }])
    expect(c.other_bills).toEqual({ count: 1, invoiced: 300, approved: 300, paid: 0 })
    expect(c.waiting_approval).toBe(1)
  })

  it('expects each work order at the larger of allocation and invoiced, and works out both margins', () => {
    const c = jobCostsFrom(rows())
    // w1 3500 (over) + w2 2000 (allocation) + supplier 300
    expect(c.money_out).toMatchObject({ allocated: 5000, invoiced: 5600, approved: 3800, paid: 1000, expected: 5800 })
    expect(c.margin).toEqual({ expected: 4200, expected_pct: 42, actual: 2400, actual_pct: 30 })
  })

  it('has no margins before there is a quote or an invoice', () => {
    const c = jobCostsFrom(rows({ quotes: [], invoices: [] }))
    expect(c.margin).toEqual({ expected: null, expected_pct: null, actual: null, actual_pct: null })
  })
})

describe('variationNote', () => {
  it('says who, how much over and the owner\'s note', () => {
    const note = variationNote(
      { supplier_name: 'Dave P', invoice_number: '1043', decision_note: 'Extra tap agreed by the assessor' },
      { code: 'over_allocation', severity: 'block', message: 'Over', detail: { over: 450, allocation: 3000, total: 3450 } },
      { tradeName: 'Dave\'s Plumbing', workOrderRef: 'WO-IRC1001-1' },
    )
    expect(note).toBe('Claim a variation from the insurer: Dave\'s Plumbing\'s invoice 1043 on WO-IRC1001-1 is $450.00 over the allocation ($3,450.00 invoiced against $3,000.00, before GST), approved as a variation. Owner\'s note: Extra tap agreed by the assessor')
  })
})
