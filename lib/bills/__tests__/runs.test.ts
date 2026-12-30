import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { abaSettingsProblems, abaText, buildAba, lodgementRef, type AbaSettings } from '../aba'

// Payment runs (tech spec §28.9): the NAB ABA file record by record, which
// approved bills can be paid, and a run from making to paid — every account
// the trade's verified one, each bill in one run only, remittance wording.

vi.mock('@/lib/work-orders/work-order-pdf', () => ({ workOrderAmountFor: (wo: { agreed_amount: number | null }) => wo.agreed_amount }))
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))
// Flags are worked out elsewhere (rules.test); here a bill keeps the ones it has
vi.mock('../checks', async importOriginal => ({
  ...(await importOriginal<typeof import('../checks')>()),
  refreshFlags: vi.fn(async (_db: unknown, b: { flags: unknown[] }) => b.flags),
}))

const settings: AbaSettings = {
  bank_code: 'NAB', apca_id: '123456', user_name: 'INSURANCE REPAIR CO', from_bsb: '086-420', from_account: '123456789',
  remitter_name: 'INSURANCE REPAIR', description: 'CREDITORS', self_balancing: false,
}

describe('ABA file', () => {
  const lines = [
    { bsb: '083004', account_number: '12345678', account_name: 'Dave\'s Plumbing', amount: 1100, reference: 'INV 1043' },
    { bsb: '063-000', account_number: '1234567', account_name: 'Sparky & Co Pty Ltd', amount: 249.99, reference: 'IRC PAYMENT 3' },
  ]

  it('makes 120-character records ending in CRLF: header, one per payment, total', () => {
    const file = buildAba(settings, lines, '2026-12-23')
    expect(file.endsWith('\r\n')).toBe(true)
    const records = file.split('\r\n').slice(0, -1)
    expect(records).toHaveLength(4)
    for (const r of records) expect(r).toHaveLength(120)
    const [head, a, b, foot] = records
    expect(head[0]).toBe('0')
    expect(head.slice(18, 20)).toBe('01')
    expect(head.slice(20, 23)).toBe('NAB')
    expect(head.slice(30, 56).trim()).toBe('INSURANCE REPAIR CO')
    expect(head.slice(56, 62)).toBe('123456')
    expect(head.slice(62, 74).trim()).toBe('CREDITORS')
    expect(head.slice(74, 80)).toBe('231226')
    // Detail: BSB, account right-aligned, code 50, cents, name, reference, trace, remitter
    expect(a.slice(0, 8)).toBe('1083-004')
    expect(a.slice(8, 17)).toBe(' 12345678')
    expect(a.slice(18, 20)).toBe('50')
    expect(a.slice(20, 30)).toBe('0000110000')
    expect(a.slice(30, 62).trim()).toBe('Dave\'s Plumbing')
    expect(a.slice(62, 80).trim()).toBe('INV 1043')
    expect(a.slice(80, 87)).toBe('086-420')
    expect(a.slice(87, 96)).toBe('123456789')
    expect(a.slice(96, 112).trim()).toBe('INSURANCE REPAIR')
    expect(a.slice(112, 120)).toBe('00000000')
    expect(b.slice(20, 30)).toBe('0000024999')
    // Total: net, credits, debits, count
    expect(foot.slice(0, 8)).toBe('7999-999')
    expect(foot.slice(20, 30)).toBe('0000134999')
    expect(foot.slice(30, 40)).toBe('0000134999')
    expect(foot.slice(40, 50)).toBe('0000000000')
    expect(foot.slice(74, 80)).toBe('000002')
  })

  it('adds the balancing debit when NAB asks for a self-balancing file', () => {
    const records = buildAba({ ...settings, self_balancing: true }, lines, '2026-12-23').split('\r\n').slice(0, -1)
    expect(records).toHaveLength(5)
    const debit = records[3]
    expect(debit.slice(18, 20)).toBe('13')
    expect(debit.slice(0, 8)).toBe('1086-420')
    expect(debit.slice(20, 30)).toBe('0000134999')
    const foot = records[4]
    expect(foot.slice(20, 30)).toBe('0000000000')
    expect(foot.slice(40, 50)).toBe('0000134999')
    expect(foot.slice(74, 80)).toBe('000003')
  })

  it('refuses bad settings, accounts and amounts', () => {
    expect(abaSettingsProblems({ ...settings, apca_id: '12' })).toHaveLength(1)
    expect(abaSettingsProblems(null)).toHaveLength(1)
    expect(() => buildAba(settings, [{ ...lines[0], bsb: '12345' }], '2026-12-23')).toThrow(/BSB/)
    expect(() => buildAba(settings, [{ ...lines[0], account_number: '12' }], '2026-12-23')).toThrow(/Account/)
    expect(() => buildAba(settings, [{ ...lines[0], amount: 0 }], '2026-12-23')).toThrow(/more than/)
    expect(() => buildAba(settings, [], '2026-12-23')).toThrow(/nothing to pay/)
  })

  it('keeps text to the BECS character set and the reference to the invoice when there is one', () => {
    expect(abaText('Café — “Smith” & Sons_Pty')).toBe('Cafe Smith & Sons Pty')
    expect(lodgementRef(['1043'], 7)).toBe('INV 1043')
    expect(lodgementRef(['1043', '1044'], 7)).toBe('IRC PAYMENT 7')
    expect(lodgementRef([null], 7)).toBe('IRC PAYMENT 7')
    expect(lodgementRef(['A-VERY-LONG-INVOICE-NUMBER'], 7).length).toBeLessThanOrEqual(18)
  })
})

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables) as never
const { paymentProblem, lineAccountProblem, createRun, exportRun, markRunPaid, cancelRun, remittanceTo, removeLine, runCandidates, savePaymentSettings, getRun } = await import('../runs')
const { remittanceEmail, remittanceHtml, sendRemittances } = await import('../remittance')

const T = 'tenant-1'
const bill = (o: Row = {}): Row => ({
  id: crypto.randomUUID(), tenant_id: T, status: 'approved', kind: 'final', on_hold: false, flags: [], trade_id: 'trade-a', job_id: null, work_order_id: null,
  invoice_number: '1043', amount_inc_gst: 1100, amount_to_pay: null, pay_by: '2026-12-30', received_at: '2026-12-16T02:00:00Z', payment_run_id: null, ...o,
})

describe('which bills can be paid', () => {
  const ok = { status: 'approved' as const, on_hold: false, trade_id: 't', flags: [], amount_to_pay: null, amount_inc_gst: 100, payment_run_id: null }
  it('needs approval, no hold, a trade with a verified account, no bank flag and an amount', () => {
    expect(paymentProblem(ok, true)).toBeNull()
    expect(paymentProblem({ ...ok, status: 'received' }, true)).toMatch(/Not approved/)
    expect(paymentProblem({ ...ok, payment_run_id: 'r' }, true)).toMatch(/Already/)
    expect(paymentProblem({ ...ok, on_hold: true }, true)).toMatch(/hold/)
    expect(paymentProblem({ ...ok, trade_id: null }, true)).toMatch(/trade/)
    expect(paymentProblem(ok, false)).toMatch(/verified bank account/)
    expect(paymentProblem({ ...ok, flags: [{ code: 'bank_changed', severity: 'block', message: 'Bank details changed.' }] }, true)).toBe('Bank details changed.')
    expect(paymentProblem({ ...ok, amount_inc_gst: 0 }, true)).toMatch(/amount/)
  })
  it('stops a line whose verified account changed after the run was made', () => {
    expect(lineAccountProblem({ bsb: '083004', account_number: '12345678' }, { bsb: '083-004', account_number: '12345678' }, 'Dave')).toBeNull()
    expect(lineAccountProblem({ bsb: '083004', account_number: '12345678' }, { bsb: '083004', account_number: '99999999' }, 'Dave')).toMatch(/changed/)
    expect(lineAccountProblem({ bsb: '083004', account_number: '12345678' }, undefined, 'Dave')).toMatch(/no longer/)
  })
})

describe('a payment run', () => {
  beforeEach(() => {
    for (const k of Object.keys(tables)) delete tables[k]
    tables.trades = [
      { id: 'trade-a', tenant_id: T, business_name: 'Dave\'s Plumbing', contact_email: 'dave@x.com', primary_contact: 'Dave Smith' },
      { id: 'trade-b', tenant_id: T, business_name: 'Sparky Co', contact_email: null, primary_contact: null },
      { id: 'trade-c', tenant_id: T, business_name: 'No Bank Ltd', contact_email: 'c@x.com', primary_contact: null },
    ]
    tables.trade_bank_accounts = [
      { trade_id: 'trade-a', tenant_id: T, bsb: '083004', account_number: '12345678', account_name: 'D Smith' },
      { trade_id: 'trade-b', tenant_id: T, bsb: '063000', account_number: '1234567', account_name: 'Sparky Co Pty Ltd' },
    ]
    tables.tenants = [{ id: T, name: 'Insurance Repair Co', trading_name: null, bsb: '086420', account_number: '123456789' }]
    tables.bills = [
      bill({ id: 'b1' }),
      bill({ id: 'b2', invoice_number: '1050', amount_inc_gst: 550 }),
      bill({ id: 'b3', trade_id: 'trade-b', invoice_number: 'S-9', amount_inc_gst: 220, pay_by: '2027-01-20' }),
      bill({ id: 'b4', trade_id: 'trade-c' }),
      bill({ id: 'b5', status: 'received' }),
    ]
    tables.payment_runs = []
    tables.payment_run_lines = []
  })

  it('lists approved bills with what is due by the day and what cannot be paid', async () => {
    const c = await runCandidates(db, T, '2026-12-31')
    expect(c.map(x => x.id).sort()).toEqual(['b1', 'b2', 'b3', 'b4'])
    expect(c.find(x => x.id === 'b3')!.due).toBe(false)
    expect(c.find(x => x.id === 'b4')!.problem).toMatch(/verified bank account/)
  })

  it('goes draft → exported → paid, one line per trade, bills paid once', async () => {
    const { run, skipped } = await createRun(db, { tenantId: T, userId: 'u1', payDate: '2026-12-23', billIds: ['b1', 'b2', 'b3', 'b4'] })
    expect(skipped).toEqual([{ bill_id: 'b4', reason: expect.stringMatching(/verified bank account/) }])
    expect(run.run_number).toBe(1)
    expect(run.total).toBe(1870)
    const lines = tables.payment_run_lines
    expect(lines).toHaveLength(2)
    expect(lines.find(l => l.trade_id === 'trade-a')).toMatchObject({ amount: 1650, lodgement_ref: 'IRC PAYMENT 1', bill_ids: ['b1', 'b2'] })
    expect(lines.find(l => l.trade_id === 'trade-b')).toMatchObject({ amount: 220, lodgement_ref: 'INV S-9' })
    expect(tables.bills.filter(b => b.payment_run_id === run.id).map(b => b.id).sort()).toEqual(['b1', 'b2', 'b3'])

    // A bill can't go in two runs
    await expect(createRun(db, { tenantId: T, userId: 'u1', payDate: '2026-12-23', billIds: ['b1'] })).rejects.toThrow(/Already in a payment run/)

    // No file before the NAB details are saved; not paid before the file
    await expect(exportRun(db, { tenantId: T, userId: 'u1', runId: run.id })).rejects.toThrow(/payment settings/)
    await expect(markRunPaid(db, { tenantId: T, userId: 'u1', runId: run.id, paidDate: '2026-12-23' })).rejects.toThrow(/Download/)
    await savePaymentSettings(db, T, 'u1', { ...settings })

    const { content, filename } = await exportRun(db, { tenantId: T, userId: 'u1', runId: run.id })
    expect(filename).toBe('IRC-payment-run-1-2026-12-23.aba')
    expect(content.split('\r\n')).toHaveLength(5)
    expect(tables.payment_runs[0]).toMatchObject({ status: 'exported', export_count: 1 })

    const paid = await markRunPaid(db, { tenantId: T, userId: 'u1', runId: run.id, paidDate: '2026-12-24' })
    expect(paid.status).toBe('paid')
    expect(tables.bills.filter(b => b.status === 'paid').map(b => [b.id, b.paid_at])).toEqual([['b1', '2026-12-24'], ['b2', '2026-12-24'], ['b3', '2026-12-24']])
    await expect(cancelRun(db, { tenantId: T, userId: 'u1', runId: run.id })).rejects.toThrow(/paid/)
    await expect(exportRun(db, { tenantId: T, userId: 'u1', runId: run.id })).rejects.toThrow(/paid/)
  })

  it('refuses the file when a trade\'s verified account changed after the run was made', async () => {
    await savePaymentSettings(db, T, 'u1', { ...settings })
    const { run } = await createRun(db, { tenantId: T, userId: 'u1', payDate: '2026-12-23', billIds: ['b1'] })
    tables.trade_bank_accounts[0].account_number = '87654321'
    await expect(exportRun(db, { tenantId: T, userId: 'u1', runId: run.id })).rejects.toThrow(/changed after this run was made/)
  })

  it('takes a trade out (back to draft) and cancelling releases the bills', async () => {
    await savePaymentSettings(db, T, 'u1', { ...settings })
    const { run } = await createRun(db, { tenantId: T, userId: 'u1', payDate: '2026-12-23', billIds: ['b1', 'b3'] })
    await exportRun(db, { tenantId: T, userId: 'u1', runId: run.id })
    const lineB = tables.payment_run_lines.find(l => l.trade_id === 'trade-b')!
    const after = await removeLine(db, { tenantId: T, runId: run.id, lineId: lineB.id as string })
    expect(after).toMatchObject({ status: 'draft', total: 1100 })
    expect(tables.bills.find(b => b.id === 'b3')!.payment_run_id).toBeNull()
    await cancelRun(db, { tenantId: T, userId: 'u1', runId: run.id })
    expect(tables.payment_runs[0].status).toBe('cancelled')
    expect(tables.bills.find(b => b.id === 'b1')).toMatchObject({ status: 'approved', payment_run_id: null })
  })

  it('remittances wait for the run to be paid; a trade with no email is marked so', async () => {
    await savePaymentSettings(db, T, 'u1', { ...settings })
    const { run } = await createRun(db, { tenantId: T, userId: 'u1', payDate: '2026-12-23', billIds: ['b3'] })
    await expect(sendRemittances(db, { tenantId: T, userId: 'u1', runId: run.id })).rejects.toThrow(/paid first/)
    await exportRun(db, { tenantId: T, userId: 'u1', runId: run.id })
    await markRunPaid(db, { tenantId: T, userId: 'u1', runId: run.id, paidDate: '2026-12-24' })
    const results = await sendRemittances(db, { tenantId: T, userId: 'u1', runId: run.id })
    expect(results).toEqual([expect.objectContaining({ status: 'no_email' })])
    expect(tables.payment_run_lines[0].remittance_status).toBe('no_email')
  })

  it('remittances go to the accounts email, or the main one without it', async () => {
    expect(remittanceTo({ contact_email: 'dave@x.com, two@x.com', accounts_email: null })).toBe('dave@x.com')
    expect(remittanceTo({ contact_email: 'dave@x.com', accounts_email: ' ' })).toBe('dave@x.com')
    expect(remittanceTo({ contact_email: 'dave@x.com', accounts_email: 'accounts@x.com; pay@x.com' })).toBe('accounts@x.com, pay@x.com')
    expect(remittanceTo({ contact_email: null, accounts_email: null })).toBe('')
    await createRun(db, { tenantId: T, userId: 'u1', payDate: '2026-12-23', billIds: ['b1'] })
    const id = tables.payment_runs[0].id as string
    expect((await getRun(db, T, id)).lines[0].trade_email).toBe('dave@x.com')
    tables.trades[0].accounts_email = 'accounts@x.com'
    expect((await getRun(db, T, id)).lines[0].trade_email).toBe('accounts@x.com')
  })

  it('remittance wording and page: amount, day, invoices, masked account', async () => {
    await createRun(db, { tenantId: T, userId: 'u1', payDate: '2026-12-23', billIds: ['b1', 'b2'] })
    const { lines } = await getRun(db, T, tables.payment_runs[0].id as string)
    const { subject, body } = remittanceEmail(lines[0], 1, '2026-12-24', 'Dave Smith')
    expect(subject).toBe('Remittance advice — payment 1')
    expect(body).toContain('Hi Dave,')
    expect(body).toContain('$1,650.00')
    expect(body).toContain('24 December 2026')
    expect(body).toContain('invoices #1043, #1050')
    const html = remittanceHtml({ name: 'Insurance Repair Co', trading_name: null, abn: null, address: null, contact_email: null, contact_phone: null }, 1, '2026-12-24', { ...lines[0], trade_name: '<b>Dave</b>' })
    expect(html).toContain('&lt;b&gt;Dave&lt;/b&gt;')
    expect(html).not.toContain('12345678')
    expect(html).toContain('5678')
  })
})
