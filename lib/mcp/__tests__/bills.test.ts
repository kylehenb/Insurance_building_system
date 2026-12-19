import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'

// Bills by voice (§28.8): reading is admin-only like the screen, decisions go
// through lib/bills/decide with the same rules, and job costs read the same
// figures as the Job Budget tab.

let level = 'allowed'
vi.mock('@/lib/permissions/resolve', () => ({
  permissionLevel: async () => level,
  refusalMessage: (action: string) => `Not allowed: ${action}`,
}))

const bill = (over: Record<string, unknown> = {}) => ({
  id: 'b1', tenant_id: 't1', job_id: 'j1', work_order_id: 'w1', trade_id: 'tr1', supplier_name: 'Dave\'s Plumbing', kind: 'final',
  invoice_number: '1043', amount_inc_gst: 1320, amount_to_pay: null, status: 'received', on_hold: false, pay_by: '2027-01-02',
  received_at: '2026-12-19T01:00:00Z', stated_due_date: null, description: null, flags: [], support: null, decline_reason: null, decision_note: null,
  trade_name: 'Dave\'s Plumbing', job_number: 'IRC1001', address: '12 Smith St', work_order_ref: 'WO-IRC1001-1', work_order_trade: 'Plumber',
  allocation: { allocation: 1000, invoiced: 1200, approved: 0, paid: 0, remaining: -200 }, days_left: 5, ...over,
})

const listBills = vi.fn(async (..._a: unknown[]) => [bill({ flags: [{ code: 'over_allocation', severity: 'block', message: '$200 over the $1,000 allocation.' }] }), bill({ id: 'b2', trade_name: 'Sparky Co', supplier_name: 'Sparky Co', days_left: 20 })])
const billTotals = vi.fn(async () => ({ needsMatching: 1, needsApproval: 2, approvedCount: 0, approvedToPay: 0, dueThisWeek: 1320, overdue: 0 }))
const getBillDetail = vi.fn(async (..._a: unknown[]) => ({ bill: bill({ flags: [{ code: 'duplicate', severity: 'block', message: 'Same number as an earlier invoice.' }] }), siblings: [], pdfUrl: null, trade: null, verifiedAccount: null, pendingBankChange: null, workOrderChoices: [] }))
vi.mock('@/lib/bills/list', () => ({ listBills: (...a: unknown[]) => listBills(...a), billTotals: () => billTotals(), getBillDetail: (...a: unknown[]) => getBillDetail(...a) }))

class BillError extends Error {}
const approveBill = vi.fn(async (_db: unknown, p: { overAllocationReason?: string | null }) => {
  if (!p.overAllocationReason) throw new BillError('It\'s over the allocation: say why.')
  return { ...bill(), status: 'approved', variation_card_id: p.overAllocationReason === 'variation' ? 'card1' : null }
})
const declineBill = vi.fn(async () => ({ ...bill(), status: 'rejected' }))
const holdBill = vi.fn(async () => ({ ...bill(), on_hold: true }))
vi.mock('@/lib/bills/decide', () => ({
  BillError, approveBill: (...a: [unknown, { overAllocationReason?: string | null }]) => approveBill(...a), declineBill: () => declineBill(), holdBill: () => holdBill(),
  editBill: vi.fn(), reopenBill: vi.fn(), setBillMatch: vi.fn(),
}))

const { listBillsTool, getBillTool, decideBillTool, getJobCostsTool } = await import('../tools/bills')
const { MCP_TOOLS } = await import('../tools/index')

const db: Record<string, Row[]> = {}
const ctx = { supabase: fakeSupabase(db) as never, tenantId: 't1', userId: 'u1' }

beforeEach(() => {
  vi.clearAllMocks()
  level = 'allowed'
  for (const k of Object.keys(db)) delete db[k]
  db.jobs = [{ id: 'j1', tenant_id: 't1', job_number: 'IRC1001', insurer: 'Castle' }]
  db.quotes = [{ tenant_id: 't1', job_id: 'j1', status: 'approved', approved_amount: 11000, gst_pct: 0.1, is_active_version: true }]
  db.invoices = []
  db.work_orders = [{ id: 'w1', tenant_id: 't1', job_id: 'j1', trade_name: 'Plumber', work_order_ref: 'WO-IRC1001-1', agreed_amount: 4000, status: 'engaged' }]
  db.scope_items = []
  db.bills = []
})

describe('bill tools', () => {
  it('are registered, and deciding needs bills.approve', () => {
    const names = MCP_TOOLS.map(t => t.name)
    expect(names).toEqual(expect.arrayContaining(['list_bills', 'get_bill', 'decide_bill', 'get_job_costs']))
    expect(decideBillTool.permission).toBe('bills.approve')
  })

  it('list_bills reads what needs approving with the failed checks and the totals', async () => {
    const res = await listBillsTool.run({}, ctx)
    expect(listBills).toHaveBeenCalledWith(expect.anything(), 't1', 'received', { jobId: null })
    expect(res.text).toContain('2 waiting for approval:')
    expect(res.text).toContain('Dave\'s Plumbing $1,320.00 final #1043 on IRC1001 (12 Smith St), pay by')
    expect(res.text).toContain('$200 over the $1,000 allocation.')
    expect(res.text).toContain('Overall: 2 to approve, 1 to match to a job')
  })

  it('list_bills filters by trade and days to pay', async () => {
    const res = await listBillsTool.run({ trade: 'sparky', due_within_days: 7 }, ctx)
    expect(res.text).toMatch(/^No invoices waiting for approval for that\./)
    const res2 = await listBillsTool.run({ trade: 'sparky' }, ctx)
    expect(res2.text).toContain('Sparky Co')
    expect(res2.text).not.toContain('Dave')
  })

  it('reading is refused below allowed, like the screen', async () => {
    level = 'blocked'
    expect((await listBillsTool.run({}, ctx)).isError).toBe(true)
    expect((await getBillTool.run({ bill_id: 'b1' }, ctx)).text).toBe('Not allowed: bills.approve')
  })

  it('get_bill says which checks need "checked" and never reads a bank account', async () => {
    const res = await getBillTool.run({ bill_id: 'b1' }, ctx)
    expect(getBillDetail).toHaveBeenCalledWith(expect.anything(), 't1', 'b1', { showBank: false })
    expect(res.text).toContain('Must sort: Same number as an earlier invoice. (approving needs "checked: duplicate")')
    expect(res.text).toContain('No verified bank account')
    expect(res.data?.needs_checked).toEqual(['duplicate'])
  })

  it('decide_bill passes the rules\' refusal back and says when a variation to-do was raised', async () => {
    const refused = await decideBillTool.run({ bill_id: 'b1', decision: 'approve' }, ctx)
    expect(refused).toMatchObject({ isError: true, text: 'It\'s over the allocation: say why.' })
    const ok = await decideBillTool.run({ bill_id: 'b1', decision: 'approve', over_allocation_reason: 'variation', checked: ['duplicate'] }, ctx)
    expect(approveBill).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ billId: 'b1', overAllocationReason: 'variation', acknowledged: ['duplicate'] }))
    expect(ok.text).toMatch(/^Approved: Dave's Plumbing #1043, \$1,320\.00/)
    expect(ok.text).toContain('claim the variation from the insurer')
  })

  it('decline needs a reason', async () => {
    expect((await decideBillTool.run({ bill_id: 'b1', decision: 'decline' }, ctx)).isError).toBe(true)
    expect((await decideBillTool.run({ bill_id: 'b1', decision: 'decline', reason: 'Duplicate' }, ctx)).text).toMatch(/^Declined: Duplicate\./)
  })

  it('get_job_costs reads the margin, and is refused without financials.view', async () => {
    const res = await getJobCostsTool.run({ job_number: 'IRC1001' }, ctx)
    expect(res.text).toContain('IRC1001, before GST: quoted $10,000.00')
    expect(res.text).toContain('Expected margin $6,000.00 (60%)')
    expect(res.text).toContain('- Plumber: allocated $4,000.00, invoiced $0.00')
    level = 'blocked'
    expect((await getJobCostsTool.run({ job_number: 'IRC1001' }, ctx)).text).toBe('Not allowed: financials.view')
  })
})
