import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import type { BillReading } from '../read'

// A trade's invoice from email to decision: read (the model is stood in for),
// matched to the work order, checked against the allocation, its bank
// details proposed; then approved — an over-allocation one only with a
// reason — and a changed account blocked until it's confirmed by phone.

vi.mock('@/lib/work-orders/work-order-pdf', () => ({ workOrderAmountFor: (wo: { agreed_amount: number | null }) => wo.agreed_amount }))
vi.mock('@/lib/activity/log', () => ({ recordSystemEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))
const learned: Row[] = []
vi.mock('@/lib/learning/events', () => ({ recordLearning: vi.fn(async (_db: unknown, e: Row) => { learned.push(e) }) }))

let reading: BillReading
vi.mock('../read', async importOriginal => ({
  ...(await importOriginal<typeof import('../read')>()),
  readBillFile: vi.fn(async () => reading),
}))

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables) as never

const { intakeFromInboundEmail } = await import('../intake')
const { approveBill, declineBill, editBill, setBillMatch, BillError } = await import('../decide')
const { approveBankChange, enterBankDetails, listBankChanges, BankDetailsError } = await import('../bank-changes')

const baseReading = (o: Partial<BillReading> = {}): BillReading => ({
  is_invoice: true, reason: null, kind: 'final', supplier_name: 'Dave\'s Plumbing', abn: '12345678901', invoice_number: '1043',
  invoice_date: '2026-12-12', due_date: '2027-01-11', amount_ex_gst: 1000, gst: 100, amount_inc_gst: 1100,
  bsb: '083004', account_number: '12345678', account_name: 'D Smith', references: ['WO-IRC1086-2'], site_address: null,
  description: 'Replace hot water unit', lines: [], less_paid: null, ...o,
})

let n = 0
const email = (o: Row = {}) => ({
  subject: 'Tax invoice 1043', fromEmail: 'dave@daveplumbing.com.au', fromName: 'Dave', bodyText: 'Please find attached our invoice.',
  gmailMessageId: `<m${++n}@x>`, receivedAt: '2026-12-18T02:00:00Z',
  attachments: [{ filename: `inv${n}.pdf`, mimeType: 'application/pdf', data: Buffer.from(`pdf ${n} ${JSON.stringify(o)}`).toString('base64') }],
  ...o,
})
const intake = async (o: Row = {}, threadJobId: string | null = null) => {
  const msg = email(o) as ReturnType<typeof email>
  const commId = `c${n}`
  tables.communications.push({ id: commId, tenant_id: 't1', job_id: threadJobId })
  return intakeFromInboundEmail(db, 't1', commId, msg, msg.attachments.map(a => ({ filename: a.filename, storage_path: `tenants/t1/comms/${commId}/${a.filename}` })), threadJobId)
}
const bill = (id: string) => tables.bills.find(b => b.id === id) as Row & { flags: { code: string }[] }

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  learned.length = 0
  Object.assign(tables, {
    trades: [{ id: 'dave', tenant_id: 't1', business_name: 'Dave\'s Plumbing', entity_name: null, abn: '12345678901', contact_email: 'dave@daveplumbing.com.au', contact_mobile: '0400 000 000', status: 'active' }],
    jobs: [{ id: 'j1', tenant_id: 't1', job_number: 'IRC1086', property_address: '12 Smith St, Bayswater', claim_number: null, insurer: 'Suncorp', current_stage: 'repairs_in_progress', created_at: '2026-11-01' },
      { id: 'm1', tenant_id: 't1', job_number: 'Job 1', property_address: '1 Other St', claim_number: null, insurer: 'Midcity', current_stage: 'repairs_in_progress', created_at: '2026-11-02' }],
    work_orders: [{ id: 'wo1', tenant_id: 't1', job_id: 'j1', trade_id: 'dave', trade_name: 'Plumber', work_order_ref: 'WO-IRC1086-2', status: 'works_complete', work_type: 'repair', agreed_amount: 1000 }],
    scope_items: [], work_order_visits: [], communications: [], bills: [], trade_bank_accounts: [], trade_bank_changes: [],
  })
  reading = baseReading()
})

describe('an invoice arriving by email', () => {
  it('becomes a bill on the work order, due 14 days after it arrived, with the trade\'s bank details proposed', async () => {
    const res = await intake()
    expect(res.billIds).toHaveLength(1)
    const b = bill(res.billIds[0])
    expect(b).toMatchObject({ trade_id: 'dave', job_id: 'j1', work_order_id: 'wo1', status: 'received', kind: 'final', pay_by: '2027-01-01', stated_due_date: '2027-01-11', match_source: 'work_order_ref' })
    // Within allocation; no verified account yet
    expect(b.flags.map(f => f.code)).toEqual(['bank_unverified'])
    expect(tables.trade_bank_changes).toHaveLength(1)
    expect(tables.trade_bank_changes[0]).toMatchObject({ trade_id: 'dave', bsb: '083004', account_number: '12345678', status: 'pending', source: 'invoice', old_account_number: null })
    expect(tables.work_orders[0].status).toBe('invoice_received')
  })

  it('isn\'t read again when the same email is processed twice', async () => {
    const msg = email()
    tables.communications.push({ id: 'cx', tenant_id: 't1', job_id: null })
    const stored = msg.attachments.map(a => ({ filename: a.filename, storage_path: `p/${a.filename}` }))
    await intakeFromInboundEmail(db, 't1', 'cx', msg, stored, null)
    const again = await intakeFromInboundEmail(db, 't1', 'cx', msg, stored, null)
    expect(again.billIds).toHaveLength(0)
    expect(tables.bills).toHaveLength(1)
  })

  it('skips attachments that aren\'t invoices, and ordinary emails cost nothing', async () => {
    reading = baseReading({ is_invoice: false, reason: 'A quote' })
    expect((await intake()).billIds).toHaveLength(0)
    const read = (await import('../read')).readBillFile as unknown as { mock: { calls: unknown[] } }
    const before = read.mock.calls.length
    tables.trades[0].contact_email = 'other@else.com'
    await intake({ subject: 'Photos from site', bodyText: 'see attached', attachments: [{ filename: 'site.pdf', mimeType: 'application/pdf', data: 'eA==' }] })
    expect(read.mock.calls.length).toBe(before)
    // The same email is read once the sender is a trade's accounts email
    tables.trades[0].accounts_email = 'dave@daveplumbing.com.au'
    await intake({ subject: 'Photos from site', bodyText: 'see attached', attachments: [{ filename: 'site.pdf', mimeType: 'application/pdf', data: 'eA==' }] })
    expect(read.mock.calls.length).toBe(before + 1)
  })

  it('a deposit is due straight away', async () => {
    reading = baseReading({ kind: 'deposit', amount_ex_gst: 300, gst: 30, amount_inc_gst: 330 })
    const b = bill((await intake()).billIds[0])
    expect(b).toMatchObject({ kind: 'deposit', pay_by: '2026-12-18' })
    expect(tables.work_orders[0].status).toBe('works_complete')
  })
})

describe('approving', () => {
  it('approves a clean invoice and records what the AI read and matched as right', async () => {
    const id = (await intake()).billIds[0]
    const approved = await approveBill(db, { tenantId: 't1', userId: 'kyle', billId: id })
    expect(approved.status).toBe('approved')
    expect(learned.map(l => [l.feature, l.outcome])).toEqual([['bill-read', 'accepted'], ['bill-match', 'accepted'], ['bill-decision', 'accepted']])
  })

  it('won\'t approve anything over the allocation without a reason — and the next invoice sees the total', async () => {
    reading = baseReading({ kind: 'deposit', invoice_number: 'D1', amount_ex_gst: 400, gst: 40, amount_inc_gst: 440 })
    const dep = (await intake()).billIds[0]
    await approveBill(db, { tenantId: 't1', userId: 'kyle', billId: dep })
    reading = baseReading({ invoice_number: '1044', amount_ex_gst: 700, gst: 70, amount_inc_gst: 770, less_paid: 440 })
    const fin = (await intake()).billIds[0]
    expect(bill(fin).flags.map(f => f.code)).toContain('over_allocation')
    await expect(approveBill(db, { tenantId: 't1', userId: 'kyle', billId: fin })).rejects.toThrow(/over the allocation/)
    const ok = await approveBill(db, { tenantId: 't1', userId: 'kyle', billId: fin, overAllocationReason: 'variation', note: 'Extra tap agreed by email' })
    expect(ok).toMatchObject({ status: 'approved', over_allocation_reason: 'variation' })
  })

  it('a possible duplicate has to be ticked as checked, and declining one clears the other', async () => {
    const first = (await intake()).billIds[0]
    const second = (await intake()).billIds[0]
    expect(bill(second).flags.map(f => f.code)).toContain('duplicate')
    await expect(approveBill(db, { tenantId: 't1', userId: 'kyle', billId: second })).rejects.toBeInstanceOf(BillError)
    await declineBill(db, { tenantId: 't1', userId: 'kyle', billId: second, reason: 'Duplicate — already received' })
    expect(bill(first).flags.map(f => f.code)).not.toContain('duplicate')
    expect(learned.at(-1)).toMatchObject({ feature: 'bill-decision', outcome: 'skipped' })
  })

  it('an edit runs the checks again and is learned from as a correction', async () => {
    const id = (await intake()).billIds[0]
    await editBill(db, { tenantId: 't1', userId: 'kyle', billId: id, edit: { amount_ex_gst: '1100', gst: '110', amount_inc_gst: '1210' } })
    expect(bill(id).flags.map(f => f.code)).toContain('over_allocation')
    await approveBill(db, { tenantId: 't1', userId: 'kyle', billId: id, overAllocationReason: 'absorb' })
    expect(learned.find(l => l.feature === 'bill-read')).toMatchObject({ outcome: 'edited' })
    expect((learned.find(l => l.feature === 'bill-read')!.changes as string[]).join()).toContain('amount inc gst: 1100 → 1210')
  })
})

describe('matching by hand', () => {
  it('an unmatched invoice is put on a job, and can\'t go on a Midcity job', async () => {
    reading = baseReading({ references: [], supplier_name: 'Bunnings' })
    tables.trades[0].contact_email = 'x@y.com'
    tables.trades[0].abn = null
    const id = (await intake({ fromEmail: 'invoices@bunnings.com.au', subject: 'Tax invoice' })).billIds[0]
    expect(bill(id)).toMatchObject({ status: 'needs_matching', job_id: null })
    await expect(setBillMatch(db, { tenantId: 't1', userId: 'kyle', billId: id, jobId: 'm1', workOrderId: null })).rejects.toThrow(/Midcity/)
    const m = await setBillMatch(db, { tenantId: 't1', userId: 'kyle', billId: id, jobId: 'j1', workOrderId: null })
    expect(m).toMatchObject({ status: 'received', job_id: 'j1', match_source: 'manual' })
    expect(learned.at(-1)).toMatchObject({ feature: 'bill-match', outcome: 'edited' })
  })
})

describe('bank details', () => {
  it('a first account is approved in one go; a different one on a later invoice blocks payment until confirmed by phone', async () => {
    await intake()
    const [first] = await listBankChanges(db, 't1')
    expect(first).toMatchObject({ trade_name: 'Dave\'s Plumbing', bank_name: 'NAB', is_change: false })
    await approveBankChange(db, { tenantId: 't1', userId: 'kyle', changeId: first.id })
    expect(tables.trade_bank_accounts[0]).toMatchObject({ trade_id: 'dave', bsb: '083004', account_number: '12345678' })

    reading = baseReading({ invoice_number: '1050', amount_ex_gst: 100, gst: 10, amount_inc_gst: 110, bsb: '062000', account_number: '99999999' })
    const scam = (await intake()).billIds[0]
    expect(bill(scam).flags.map(f => f.code)).toContain('bank_changed')
    const [change] = await listBankChanges(db, 't1')
    expect(change).toMatchObject({ is_change: true, old_account_number: '12345678', account_number: '99999999' })
    await expect(approveBankChange(db, { tenantId: 't1', userId: 'kyle', changeId: change.id })).rejects.toBeInstanceOf(BankDetailsError)
    await approveBankChange(db, { tenantId: 't1', userId: 'kyle', changeId: change.id, confirmedWith: 'Dave, on 0400 000 000' })
    expect(tables.trade_bank_accounts[0].account_number).toBe('99999999')
    expect(bill(scam).flags.map(f => f.code)).not.toContain('bank_changed')
    expect(tables.trade_bank_changes.find(c => c.id === change.id)).toMatchObject({ status: 'approved', confirmed_with: 'Dave, on 0400 000 000' })
  })

  it('a final invoice before the works are complete is flagged', async () => {
    tables.work_orders[0].status = 'engaged'
    tables.work_order_visits.push({ id: 'v1', tenant_id: 't1', work_order_id: 'wo1', status: 'confirmed' })
    const id = (await intake()).billIds[0]
    expect(bill(id).flags.map(f => f.code)).toContain('works_incomplete')
  })

  it('details entered by hand: a replacement needs who confirmed it', async () => {
    await enterBankDetails(db, { tenantId: 't1', userId: 'kyle', tradeId: 'dave', bsb: '083-004', accountNumber: '12345678' })
    await expect(enterBankDetails(db, { tenantId: 't1', userId: 'kyle', tradeId: 'dave', bsb: '083004', accountNumber: '87654321' })).rejects.toThrow(/number on file/)
    await expect(enterBankDetails(db, { tenantId: 't1', userId: 'kyle', tradeId: 'dave', bsb: '08300', accountNumber: '87654321', confirmedWith: 'Dave' })).rejects.toThrow(/6 digits/)
    await enterBankDetails(db, { tenantId: 't1', userId: 'kyle', tradeId: 'dave', bsb: '083004', accountNumber: '87654321', confirmedWith: 'Dave' })
    expect(tables.trade_bank_accounts[0].account_number).toBe('87654321')
    expect(tables.trade_bank_changes.map(c => c.status)).toEqual(['approved', 'approved'])
  })
})
