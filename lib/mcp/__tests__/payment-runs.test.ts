import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'

// Payment runs by voice (§28.9): reading is admin-only like the screen; a run
// is made from what's due through lib/bills/runs (verified accounts only),
// marked paid, a trade taken out, and remittances sent — never the ABA file.

let level = 'allowed'
vi.mock('@/lib/permissions/resolve', () => ({
  permissionLevel: async () => level,
  refusalMessage: (action: string) => `Not allowed: ${action}`,
}))
vi.mock('@/lib/work-orders/work-order-pdf', () => ({ workOrderAmountFor: (wo: { agreed_amount: number | null }) => wo.agreed_amount }))
vi.mock('@/lib/bills/checks', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/bills/checks')>()),
  refreshFlags: vi.fn(async (_db: unknown, b: { flags: unknown[] }) => b.flags),
}))
const sendRemittances = vi.fn(async (..._a: unknown[]) => [{ line_id: 'l1', trade_name: 'Dave\'s Plumbing', status: 'sent' }])
vi.mock('@/lib/bills/remittance', () => ({ sendRemittances: (...a: unknown[]) => sendRemittances(...a) }))

const { listPaymentRunsTool, getPaymentRunTool, createPaymentRunTool, updatePaymentRunTool, sendRemittancesTool } = await import('../tools/payment-runs')
const { MCP_TOOLS } = await import('../tools/index')

const T = 't1'
const db: Record<string, Row[]> = {}
const ctx = { supabase: fakeSupabase(db) as never, tenantId: T, userId: 'u1' }
const bill = (o: Row): Row => ({
  tenant_id: T, status: 'approved', kind: 'final', on_hold: false, flags: [], job_id: null, work_order_id: null, amount_to_pay: null,
  received_at: '2026-12-16T02:00:00Z', payment_run_id: null, ...o,
})

beforeEach(() => {
  vi.clearAllMocks()
  level = 'allowed'
  for (const k of Object.keys(db)) delete db[k]
  db.trades = [
    { id: 'ta', tenant_id: T, business_name: 'Dave\'s Plumbing', contact_email: 'dave@x.com' },
    { id: 'tb', tenant_id: T, business_name: 'Sparky Co', contact_email: 's@x.com' },
    { id: 'tc', tenant_id: T, business_name: 'No Bank Ltd', contact_email: null },
  ]
  db.trade_bank_accounts = [
    { trade_id: 'ta', tenant_id: T, bsb: '083004', account_number: '12345678', account_name: 'D Smith' },
    { trade_id: 'tb', tenant_id: T, bsb: '063000', account_number: '1234567', account_name: 'Sparky' },
  ]
  db.tenants = [{ id: T, name: 'IRC', bsb: '086420', account_number: '123456789' }]
  db.bills = [
    bill({ id: 'b1', trade_id: 'ta', invoice_number: '1043', amount_inc_gst: 1100, pay_by: '2026-12-22' }),
    bill({ id: 'b2', trade_id: 'tb', invoice_number: 'S9', amount_inc_gst: 440, pay_by: '2026-12-23' }),
    bill({ id: 'b3', trade_id: 'tb', invoice_number: 'S10', amount_inc_gst: 220, pay_by: '2027-02-01' }),
    bill({ id: 'b4', trade_id: 'tc', invoice_number: 'N1', amount_inc_gst: 99, pay_by: '2026-12-20' }),
  ]
  db.payment_runs = []
  db.payment_run_lines = []
})

describe('payment run voice tools', () => {
  it('are registered; changes need bills.pay or bills.remittance', () => {
    const names = MCP_TOOLS.map(t => t.name)
    for (const n of ['list_payment_runs', 'get_payment_run', 'create_payment_run', 'update_payment_run', 'send_remittances']) expect(names).toContain(n)
    expect(createPaymentRunTool.permission).toBe('bills.pay')
    expect(updatePaymentRunTool.permission).toBe('bills.pay')
    expect(sendRemittancesTool.permission).toBe('bills.remittance')
  })

  it('says what is due by a day, what can\'t be paid and why, and that settings are missing', async () => {
    const out = await listPaymentRunsTool.run({ pay_date: '2026-12-24' }, ctx)
    expect(out.text).toContain('2 invoices, $1,540.00')
    expect(out.text).toContain('1 more approved and not due yet')
    expect(out.text).toMatch(/No Bank Ltd \$99\.00 — No verified bank account/)
    expect(out.text).toContain('payment settings aren\'t filled in')
    level = 'approval'
    expect((await listPaymentRunsTool.run({}, ctx)).isError).toBe(true)
  })

  it('makes a run of what is due, leaving a trade out when asked, then reads it back', async () => {
    const out = await createPaymentRunTool.run({ pay_date: '2026-12-24', leave_out: ['sparky'] }, ctx)
    expect(out.text).toMatch(/Payment run 1 made: \$1,100\.00 to Dave's Plumbing/)
    expect(db.bills.find(b => b.id === 'b2')!.payment_run_id).toBeNull()
    const read = await getPaymentRunTool.run({}, ctx)
    expect(read.text).toContain('Run 1: $1,100.00')
    expect(read.text).toContain('#1043')
    expect(read.text).toContain('download the ABA file')
  })

  it('marks paid only after the file; takes a trade out; sends remittances for a paid run', async () => {
    await createPaymentRunTool.run({ pay_date: '2026-12-24' }, ctx)
    const early = await updatePaymentRunTool.run({ action: 'mark_paid' }, ctx)
    expect(early.isError).toBe(true)
    expect(early.text).toMatch(/Download the ABA file/)
    const out = await updatePaymentRunTool.run({ action: 'remove_trade', trade: 'sparky' }, ctx)
    expect(out.text).toMatch(/Sparky Co taken out of run 1; it's now \$1,100\.00/)
    // The file is downloaded on the screen; here it's as if it had been
    db.payment_runs[0].status = 'exported'
    const paid = await updatePaymentRunTool.run({ run_number: 1, action: 'mark_paid', paid_date: '2026-12-24' }, ctx)
    expect(paid.text).toMatch(/marked paid/)
    expect(db.bills.find(b => b.id === 'b1')!.status).toBe('paid')
    const sent = await sendRemittancesTool.run({}, ctx)
    expect(sent.text).toContain('Remittances sent to Dave\'s Plumbing')
    expect(sendRemittances).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ runId: db.payment_runs[0].id, lineId: null }))
  })
})
