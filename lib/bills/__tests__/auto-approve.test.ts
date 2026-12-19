import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Auto-approve per trade (§28.10): only a clean invoice from a trade that's
// switched on approves itself; never over allocation or with bank trouble;
// the track record counts edits and declines against the trade; an undo —
// from the bill or from Done for you — reopens it and turns the trade off.

vi.mock('@/lib/work-orders/work-order-pdf', () => ({ workOrderAmountFor: (wo: { agreed_amount: number | null }) => wo.agreed_amount }))
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))
vi.mock('@/lib/activity/log', () => ({ recordSystemEvent: vi.fn(async () => {}) }))
const learned: Row[] = []
vi.mock('@/lib/learning/events', () => ({ recordLearning: vi.fn(async (_db: unknown, e: Row) => { learned.push(e) }) }))
vi.mock('../checks', async importOriginal => ({
  ...(await importOriginal<typeof import('../checks')>()),
  refreshFlags: vi.fn(async (_db: unknown, b: { flags: unknown[] }) => b.flags),
  refreshRelated: vi.fn(async () => {}),
}))

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables) as never
const { autoApproveProblem, trackRecord, tryAutoApprove, setTradeAutoApprove, listTradeAutoApprove } = await import('../auto-approve')
const { reopenBill } = await import('../decide')
const { undoAutoAction } = await import('@/lib/automation/auto-bookings')

const T = 't1'
const reading = { kind: 'final', supplier_name: 'Dave', invoice_number: '1', amount_inc_gst: 1100 }
const bill = (o: Row = {}): Row => ({
  id: crypto.randomUUID(), tenant_id: T, status: 'received', kind: 'final', on_hold: false, flags: [], trade_id: 'ta', job_id: 'j1', work_order_id: 'w1',
  read_status: 'read', invoice_number: '1', supplier_name: 'Dave', amount_inc_gst: 1100, amount_to_pay: null, payment_run_id: null, auto_approved: false,
  ai_reading: reading, match_source: 'work_order_ref', decided_at: null, decided_by: null, over_allocation_reason: null, ...o,
})

describe('which invoices can approve themselves', () => {
  const ok = { status: 'received' as const, job_id: 'j', work_order_id: 'w', trade_id: 't', read_status: 'read' as const, on_hold: false, amount_to_pay: null, amount_inc_gst: 100, payment_run_id: null }
  it('needs a clean, matched, readable invoice with nothing failing', () => {
    expect(autoApproveProblem(ok, [])).toBeNull()
    expect(autoApproveProblem(ok, [{ code: 'over_allocation', severity: 'block', message: 'Over.' }])).toMatch(/Over/)
    expect(autoApproveProblem(ok, [{ code: 'bank_changed', severity: 'block', message: 'Bank changed.' }])).toMatch(/Bank/)
    expect(autoApproveProblem(ok, [{ code: 'gst_unexpected', severity: 'warn', message: 'GST.' }])).toMatch(/GST/)
    expect(autoApproveProblem(ok, [{ code: 'no_work_order', severity: 'info', message: 'fyi' }])).toBeNull()
    expect(autoApproveProblem({ ...ok, work_order_id: null }, [])).toMatch(/work order/)
    expect(autoApproveProblem({ ...ok, read_status: 'failed' }, [])).toMatch(/read/)
    expect(autoApproveProblem({ ...ok, on_hold: true }, [])).toMatch(/hold/)
    expect(autoApproveProblem({ ...ok, status: 'approved' }, [])).toMatch(/Not waiting/)
  })

  it('suggests a trade only after 39 of its last 40 decisions were approved exactly as read', () => {
    const decided = (n: number, o: Row = {}) => Array.from({ length: n }, (_, i) => bill({ status: 'approved', decided_by: 'u1', decided_at: `2026-11-${String((i % 28) + 1).padStart(2, '0')}T0${i % 10}:00:00Z`, ...o }))
    expect(trackRecord(decided(40) as never)).toMatchObject({ decided: 40, accepted: 40, ready: true })
    expect(trackRecord(decided(20) as never).ready).toBe(false)
    const withEdits = [...decided(36), ...decided(4, { amount_inc_gst: 999 })]
    expect(trackRecord(withEdits as never)).toMatchObject({ accepted: 36, ready: false })
    const withDecline = [...decided(39), ...decided(1, { status: 'rejected' })]
    expect(trackRecord(withDecline as never)).toMatchObject({ accepted: 39, ready: true })
    // Over-allocation approvals and its own auto approvals don't count either way
    expect(trackRecord([...decided(3, { over_allocation_reason: 'variation' }), ...decided(2, { auto_approved: true })] as never).decided).toBe(0)
  })
})

describe('auto-approving and undoing', () => {
  beforeEach(() => {
    for (const k of Object.keys(tables)) delete tables[k]
    learned.length = 0
    tables.trades = [{ id: 'ta', tenant_id: T, business_name: 'Dave\'s Plumbing' }]
    tables.bills = []
    tables.trade_auto_approve = []
    tables.auto_actions = []
    tables.work_orders = [{ id: 'w1', tenant_id: T, job_id: 'j1', agreed_amount: 1000 }]
  })

  it('does nothing until the trade is switched on, then approves a clean invoice and puts it in Done for you', async () => {
    const b = bill()
    tables.bills.push(b)
    expect(await tryAutoApprove(db, b as never)).toBe(false)
    expect(tables.bills[0].status).toBe('received')

    await setTradeAutoApprove(db, { tenantId: T, userId: 'u1', tradeId: 'ta', enabled: true })
    expect(await tryAutoApprove(db, b as never)).toBe(true)
    expect(tables.bills[0]).toMatchObject({ status: 'approved', auto_approved: true, decided_by: null })
    expect(tables.auto_actions[0]).toMatchObject({ kind: 'bill_approved', source: 'bill', source_ref: b.id, status: 'done' })
    expect(tables.auto_actions[0].summary).toMatch(/Approved Dave's Plumbing's invoice 1 for \$1,100\.00/)
    expect(learned.at(-1)).toMatchObject({ feature: 'bill-decision', outcome: 'auto' })
  })

  it('never approves one over the allocation or with bank details changed', async () => {
    await setTradeAutoApprove(db, { tenantId: T, userId: 'u1', tradeId: 'ta', enabled: true })
    const over = bill({ flags: [{ code: 'over_allocation', severity: 'block', message: 'Over.' }] })
    const bank = bill({ flags: [{ code: 'bank_changed', severity: 'block', message: 'Changed.' }] })
    tables.bills.push(over, bank)
    expect(await tryAutoApprove(db, over as never)).toBe(false)
    expect(await tryAutoApprove(db, bank as never)).toBe(false)
    expect(tables.bills.every(x => x.status === 'received')).toBe(true)
    expect(tables.auto_actions).toHaveLength(0)
  })

  it('an undo from the bill reopens it and turns the trade off, saying why', async () => {
    await setTradeAutoApprove(db, { tenantId: T, userId: 'u1', tradeId: 'ta', enabled: true })
    const b = bill()
    tables.bills.push(b)
    await tryAutoApprove(db, b as never)
    await reopenBill(db, { tenantId: T, userId: 'u1', billId: b.id as string, reason: 'the work wasn\'t finished' })
    expect(tables.bills[0]).toMatchObject({ status: 'received', auto_approved: false })
    expect(tables.auto_actions[0].status).toBe('undone')
    expect(tables.trade_auto_approve[0]).toMatchObject({ enabled: false })
    expect(tables.trade_auto_approve[0].off_reason).toMatch(/the work wasn't finished/)
    expect(learned.at(-1)).toMatchObject({ outcome: 'instructed', instruction: 'the work wasn\'t finished' })
    // A second invoice now waits
    const next = bill({ invoice_number: '2' })
    tables.bills.push(next)
    expect(await tryAutoApprove(db, next as never)).toBe(false)
  })

  it('an undo from Done for you does the same', async () => {
    await setTradeAutoApprove(db, { tenantId: T, userId: 'u1', tradeId: 'ta', enabled: true })
    const b = bill()
    tables.bills.push(b)
    await tryAutoApprove(db, b as never)
    const undone = await undoAutoAction(db, T, tables.auto_actions[0].id as string, 'u1')
    expect(undone.status).toBe('undone')
    expect(tables.bills[0].status).toBe('received')
    expect(tables.trade_auto_approve[0].enabled).toBe(false)
  })

  it('lists trades with their record and suggests a ready one once', async () => {
    for (let i = 0; i < 40; i++) tables.bills.push(bill({ status: 'approved', decided_by: 'u1', decided_at: new Date(Date.UTC(2026, 10, 1, i)).toISOString() }))
    const [t] = await listTradeAutoApprove(db, T)
    expect(t).toMatchObject({ trade_name: 'Dave\'s Plumbing', enabled: false, suggested: true, record: { decided: 40, accepted: 40, ready: true } })
    expect(tables.trade_auto_approve[0].suggested_at).toBeTruthy()
  })
})
