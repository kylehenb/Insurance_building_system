import { describe, it, expect, vi } from 'vitest'

// The work order PDF module pulls in the PDF renderer; the allocation figure is all the checks need from it
vi.mock('@/lib/work-orders/work-order-pdf', () => ({ workOrderAmountFor: (wo: { agreed_amount: number | null }) => wo.agreed_amount }))

const { payBy, perthDay, addDays } = await import('../dates')
const { bankProblems, bankForBsb, formatBsb, maskAccount, normaliseAccount, normaliseBsb, sameAccount } = await import('../bank')
const { mightHoldBill, toReading, billFiles } = await import('../read')
const { findReferences, findTrade, pickMatch, sameAddress } = await import('../match')
const { computeFlags, exGstOf } = await import('../checks')
const { totalsOf } = await import('../list')
const { cleanEdit, declineDraft, readChanges, BillError } = await import('../decide')
const { startingStatus } = await import('../intake')

// The rules of trade and supplier invoices (tech spec §28), on facts given
// straight to them.

describe('pay-by', () => {
  it('is 14 days after it arrived, whatever the invoice says — a deposit, the day it arrived', () => {
    // 8pm UTC on 18 Dec is 4am on 19 Dec in Perth
    expect(perthDay('2026-12-18T20:00:00Z')).toBe('2026-12-19')
    expect(payBy('2026-12-18T20:00:00Z', 'final')).toBe('2027-01-02')
    expect(payBy('2026-12-18T20:00:00Z', 'progress')).toBe('2027-01-02')
    expect(payBy('2026-12-18T20:00:00Z', 'deposit')).toBe('2026-12-19')
    expect(addDays('2026-02-27', 2)).toBe('2026-03-01')
  })
})

describe('bank details', () => {
  it('tidies, checks and compares accounts strictly', () => {
    expect(normaliseBsb('083-004')).toBe('083004')
    expect(normaliseBsb('83004')).toBeNull()
    expect(normaliseAccount('12 345 678')).toBe('12345678')
    expect(normaliseAccount('1234')).toBeNull()
    expect(bankProblems('083004', '12345678')).toEqual([])
    expect(bankProblems('0830', '12')).toHaveLength(2)
    expect(formatBsb('083004')).toBe('083-004')
    expect(maskAccount('12345678')).toBe('…5678')
    expect(bankForBsb('083-004')).toBe('NAB')
    expect(bankForBsb('484-799')).toBe('Suncorp')
    expect(bankForBsb('999-999')).toBeNull()
    expect(sameAccount({ bsb: '083-004', account_number: '012345678' }, { bsb: '083004', account_number: '12345678' })).toBe(true)
    expect(sameAccount({ bsb: '083004', account_number: '12345678' }, { bsb: '083004', account_number: '12345679' })).toBe(false)
    expect(sameAccount({ bsb: '083004', account_number: '12345678' }, { bsb: '063004', account_number: '12345678' })).toBe(false)
  })
})

describe('reading an invoice', () => {
  it('keeps what makes sense from the model\'s reply and fills in the third amount', () => {
    const r = toReading({
      is_invoice: true, kind: 'deposit', supplier_name: ' Dave\'s Plumbing ', abn: '12 345 678 901', invoice_number: 'INV-1043',
      invoice_date: '2026-12-12', due_date: '12/01/2027', amount_ex_gst: '1,000.00', gst: 100, bsb: '083-004', account_number: '1234 5678',
      references: ['WO-IRC1086-2', '', 7], lines: [{ description: 'Labour', quantity: 1, unit_price: 1000, amount: 1000 }, null],
    })
    expect(r).toMatchObject({ is_invoice: true, kind: 'deposit', supplier_name: 'Dave\'s Plumbing', abn: '12345678901', invoice_number: 'INV-1043', invoice_date: '2026-12-12', due_date: null, amount_ex_gst: 1000, gst: 100, amount_inc_gst: 1100, bsb: '083004', account_number: '12345678', references: ['WO-IRC1086-2'] })
    expect(r.lines).toHaveLength(1)
    expect(toReading({ is_invoice: 'yes', kind: 'weird' })).toMatchObject({ is_invoice: false, kind: 'final', bsb: null })
  })

  it('only looks at emails with a PDF from a trade, or with invoice words', () => {
    const pdf = [{ filename: 'scan.pdf', mimeType: 'application/pdf' }]
    expect(mightHoldBill({ subject: 'Photos', fromEmail: 'a@b.com', bodyText: 'see attached' }, pdf, true)).toBe(true)
    expect(mightHoldBill({ subject: 'Photos', fromEmail: 'a@b.com', bodyText: 'see attached' }, pdf, false)).toBe(false)
    expect(mightHoldBill({ subject: 'Tax Invoice 1043', fromEmail: 'a@b.com', bodyText: '' }, pdf, false)).toBe(true)
    expect(mightHoldBill({ subject: 'Remittance advice', fromEmail: 'insurer@x.com', bodyText: 'invoice 22 paid' }, pdf, false)).toBe(false)
    expect(mightHoldBill({ subject: 'Invoice', fromEmail: 'a@b.com', bodyText: '' }, [], true)).toBe(false)
    expect(mightHoldBill({ subject: 'Hi', fromEmail: 'a@b.com', bodyText: 'invoice attached' }, [{ filename: 'IMG_1.jpg', mimeType: 'image/jpeg' }], false)).toBe(true)
    expect(billFiles([{ filename: 'image001.png', mimeType: 'image/png' }, { filename: 'inv.pdf', mimeType: 'application/pdf' }]).map(f => f.filename)).toEqual(['inv.pdf'])
  })
})

describe('matching', () => {
  const trades = [
    { id: 'dave', business_name: 'Dave\'s Plumbing', entity_name: 'D Smith Pty Ltd', abn: '12345678901', contact_email: 'dave@daveplumbing.com.au' },
    { id: 'sparky', business_name: 'Sparky Bros Electrical', entity_name: null, abn: '98765432109', contact_email: 'jobs@sparkybros.com.au' },
    { id: 'gmail1', business_name: 'Tony Tiling', entity_name: null, abn: null, contact_email: 'tonytiles@gmail.com' },
  ]
  const jobs = [
    { id: 'j1', job_number: 'IRC1086', property_address: '12 Smith Street, Bayswater WA 6053', claim_number: 'CHCCLM123', insurer: 'Suncorp', current_stage: 'repairs_in_progress' },
    { id: 'j2', job_number: 'IRC1087', property_address: '4/9 Ocean Drive, Scarborough WA', claim_number: null, insurer: 'AAI', current_stage: 'repairs_in_progress' },
    { id: 'm1', job_number: 'Job 82823', property_address: '1 Midcity Way', claim_number: null, insurer: 'Midcity', current_stage: 'repairs_in_progress' },
  ]
  const workOrders = [
    { id: 'wo1', job_id: 'j1', trade_id: 'dave', trade_name: 'Plumber', work_order_ref: 'WO-IRC1086-2', status: 'engaged', work_type: 'repair' },
    { id: 'wo2', job_id: 'j2', trade_id: 'dave', trade_name: 'Plumber', work_order_ref: 'WO-IRC1087-1', status: 'pending', work_type: 'repair' },
    { id: 'wo3', job_id: 'j2', trade_id: 'sparky', trade_name: 'Electrician', work_order_ref: 'WO-IRC1087-2', status: 'engaged', work_type: 'repair' },
    { id: 'wom', job_id: 'm1', trade_id: 'sparky', trade_name: 'Electrician', work_order_ref: 'WO-M-1', status: 'engaged', work_type: 'repair' },
  ]
  const data = { trades, workOrders, jobs }
  const reading = (o: Record<string, unknown> = {}) => ({ abn: null, supplier_name: null, references: [], site_address: null, kind: 'final' as const, ...o })

  it('finds the trade by ABN, email, company domain, then name — never by a free mail domain alone', () => {
    expect(findTrade(trades, reading({ abn: '12 345 678 901' }), null)?.id).toBe('dave')
    expect(findTrade(trades, reading(), 'JOBS@sparkybros.com.au')?.id).toBe('sparky')
    expect(findTrade(trades, reading(), 'accounts@daveplumbing.com.au')?.id).toBe('dave')
    expect(findTrade(trades, reading(), 'someone@gmail.com')).toBeNull()
    expect(findTrade(trades, reading({ supplier_name: 'Sparky Bros Electrical Pty Ltd' }), null)?.id).toBe('sparky')
  })

  it('finds the trade by its accounts email, but not by that email\'s domain or one several trades share', () => {
    const withAccounts = trades.map(t => t.id === 'gmail1' ? { ...t, accounts_email: 'pay@bookkeeper.com.au, tonybooks@gmail.com' } : t)
    expect(findTrade(withAccounts, reading(), 'Pay@bookkeeper.com.au')?.id).toBe('gmail1')
    expect(findTrade(withAccounts, reading(), 'tonybooks@gmail.com')?.id).toBe('gmail1')
    expect(findTrade(withAccounts, reading(), 'jane@bookkeeper.com.au')).toBeNull()
    expect(findTrade(withAccounts.map(t => ({ ...t, accounts_email: 'pay@bookkeeper.com.au' })), reading(), 'pay@bookkeeper.com.au')).toBeNull()
  })

  it('reads work order and job numbers, and compares addresses by number and street', () => {
    expect(findReferences(['Ref: WO-IRC1086-02 and job IRC 1087'])).toEqual({ workOrderRefs: ['WO-IRC1086-2'], jobNumbers: ['IRC1086', 'IRC1087'] })
    expect(sameAddress('12 Smith St, Bayswater', '12 Smith Street, Bayswater WA 6053')).toBe(true)
    expect(sameAddress('14 Smith St, Bayswater', '12 Smith Street, Bayswater WA 6053')).toBe(false)
  })

  it('a work order number names the work order', () => {
    expect(pickMatch({ reading: reading({ references: ['WO-IRC1087-1'] }), fromEmail: 'dave@daveplumbing.com.au', threadJobId: null, text: '' }, data))
      .toMatchObject({ tradeId: 'dave', jobId: 'j2', workOrderId: 'wo2', source: 'work_order_ref' })
  })

  it('a job number, the thread, or the site address picks the trade\'s work order on that job', () => {
    expect(pickMatch({ reading: reading(), fromEmail: 'dave@daveplumbing.com.au', threadJobId: null, text: 'Invoice for IRC1086' }, data)).toMatchObject({ jobId: 'j1', workOrderId: 'wo1', source: 'job_ref' })
    expect(pickMatch({ reading: reading(), fromEmail: 'dave@daveplumbing.com.au', threadJobId: 'j2', text: '' }, data)).toMatchObject({ jobId: 'j2', workOrderId: 'wo2', source: 'thread' })
    expect(pickMatch({ reading: reading({ site_address: '12 Smith St Bayswater' }), fromEmail: 'dave@daveplumbing.com.au', threadJobId: null, text: '' }, data)).toMatchObject({ jobId: 'j1', workOrderId: 'wo1', source: 'address' })
  })

  it('with nothing to go on and two open work orders, it asks — showing both', () => {
    const m = pickMatch({ reading: reading(), fromEmail: 'dave@daveplumbing.com.au', threadJobId: null, text: '' }, data)
    expect(m).toMatchObject({ tradeId: 'dave', jobId: null, workOrderId: null })
    expect(m.candidates.map(c => c.work_order_id).sort()).toEqual(['wo1', 'wo2'])
    expect(startingStatus(m)).toBe('needs_matching')
  })

  it('a trade\'s only open work order is matched; Midcity\'s jobs never are', () => {
    // Sparky has one IRC work order (wo3) and one on Midcity's job
    expect(pickMatch({ reading: reading(), fromEmail: 'jobs@sparkybros.com.au', threadJobId: null, text: '' }, data)).toMatchObject({ jobId: 'j2', workOrderId: 'wo3', source: 'only_work_order' })
    expect(pickMatch({ reading: reading({ references: ['WO-M-1'] }), fromEmail: 'jobs@sparkybros.com.au', threadJobId: 'm1', text: '' }, data).workOrderId).toBe('wo3')
  })

  it('a supplier with a job number goes on the job with no work order', () => {
    const m = pickMatch({ reading: reading({ supplier_name: 'Bunnings' }), fromEmail: 'invoices@bunnings.com.au', threadJobId: null, text: 'PO IRC1087' }, data)
    expect(m).toMatchObject({ tradeId: null, jobId: 'j2', workOrderId: null })
    expect(startingStatus(m)).toBe('received')
  })
})

describe('checks', () => {
  const bill = (o: Record<string, unknown> = {}) => ({
    id: 'b1', kind: 'final', trade_id: 'dave', job_id: 'j1', work_order_id: 'wo1', invoice_number: '1043', invoice_date: '2026-12-12',
    received_at: '2026-12-18T02:00:00Z', abn: '12345678901', amount_ex_gst: 1000, gst: 100, amount_inc_gst: 1100, amount_to_pay: null,
    bank_bsb: null, bank_account_number: null, lines: [], pdf_hash: 'h1', read_status: 'read', status: 'received', less_paid: null, ...o,
  }) as never
  const other = (o: Record<string, unknown> = {}) => ({
    id: 'b0', kind: 'deposit', trade_id: 'dave', job_id: 'j1', work_order_id: 'wo1', invoice_number: '1001', received_at: '2026-11-01T02:00:00Z',
    amount_ex_gst: 300, gst: 30, amount_inc_gst: 330, amount_to_pay: null, pdf_hash: 'h0', status: 'approved', ...o,
  }) as never
  const ctx = (o: Record<string, unknown> = {}) => ({ bill: bill(), allocation: 1000, others: [], trade: { abn: '12345678901', business_name: 'Dave\'s Plumbing' }, verifiedAccount: { bsb: '083004', account_number: '12345678' }, worksComplete: true, ...o }) as never
  const codes = (c: unknown) => computeFlags(c as never).map(f => f.code)

  it('passes an invoice at its allocation', () => {
    expect(codes(ctx())).toEqual([])
  })

  it('flags anything over the allocation, counting earlier invoices on the work order — to the cent', () => {
    const flags = computeFlags(ctx({ bill: bill({ amount_ex_gst: 800, amount_inc_gst: 880, gst: 80 }), others: [other()] }))
    const over = flags.find(f => f.code === 'over_allocation')!
    expect(over.severity).toBe('block')
    expect(over.detail).toMatchObject({ allocation: 1000, earlier: 300, total: 1100, over: 100 })
    expect(codes(ctx({ bill: bill({ amount_ex_gst: 1000.01, amount_inc_gst: 1100.01, gst: 100 }) }))).toContain('over_allocation')
    // A declined one doesn't count
    expect(codes(ctx({ bill: bill({ amount_ex_gst: 700, gst: 70, amount_inc_gst: 770 }), others: [other({ status: 'rejected' })] }))).toEqual([])
    // An edited amount to pay is what counts
    expect(codes(ctx({ bill: bill({ amount_ex_gst: 1200, gst: 120, amount_inc_gst: 1320, amount_to_pay: 1100 }) }))).toEqual([])
  })

  it('flags duplicates by number, by file, or same amount on the job within 30 days', () => {
    expect(codes(ctx({ others: [other({ invoice_number: '1043', kind: 'final', amount_ex_gst: 1, amount_inc_gst: 1.1, gst: 0.1, work_order_id: 'wo9' })] }))).toContain('duplicate')
    expect(codes(ctx({ others: [other({ pdf_hash: 'h1', trade_id: 'x', work_order_id: 'wo9' })] }))).toContain('duplicate')
    expect(codes(ctx({ others: [other({ amount_inc_gst: 1100, received_at: '2026-12-01T02:00:00Z', work_order_id: 'wo9' })] }))).toContain('duplicate')
    expect(codes(ctx({ others: [other({ amount_inc_gst: 1100, received_at: '2026-10-01T02:00:00Z', work_order_id: 'wo9' })] }))).not.toContain('duplicate')
  })

  it('flags a final invoice for the full amount after a deposit, unless it takes the deposit off', () => {
    expect(codes(ctx({ others: [other()] }))).toContain('deposit_not_deducted')
    expect(codes(ctx({ bill: bill({ less_paid: 330 }), others: [other()] }))).not.toContain('deposit_not_deducted')
    expect(codes(ctx({ bill: bill({ amount_ex_gst: 700, gst: 70, amount_inc_gst: 770 }), others: [other()] }))).not.toContain('deposit_not_deducted')
  })

  it('blocks a bank account that isn\'t the verified one, and notes a trade with none', () => {
    const changed = computeFlags(ctx({ bill: bill({ bank_bsb: '062000', bank_account_number: '99999999' }) })).find(f => f.code === 'bank_changed')!
    expect(changed.severity).toBe('block')
    expect(changed.message).toMatch(/NOT the verified one/)
    expect(codes(ctx({ bill: bill({ bank_bsb: '083004', bank_account_number: '12345678' }) }))).toEqual([])
    expect(codes(ctx({ verifiedAccount: null }))).toEqual(['bank_unverified'])
  })

  it('flags ABN, GST, sums, works not complete, no work order and no allocation', () => {
    expect(codes(ctx({ bill: bill({ abn: '11111111111' }) }))).toContain('abn_mismatch')
    expect(codes(ctx({ bill: bill({ gst: 150, amount_inc_gst: 1150 }) }))).toContain('gst_unexpected')
    expect(codes(ctx({ bill: bill({ amount_inc_gst: 1200 }) }))).toContain('arithmetic')
    expect(codes(ctx({ bill: bill({ lines: [{ description: 'a', quantity: 1, unit_price: 1, amount: 400 }, { description: 'b', quantity: 1, unit_price: 1, amount: 400 }] }) }))).toContain('arithmetic')
    expect(codes(ctx({ worksComplete: false }))).toContain('works_incomplete')
    expect(codes(ctx({ bill: bill({ work_order_id: null }), allocation: null }))).toContain('no_work_order')
    expect(codes(ctx({ bill: bill({ work_order_id: null, kind: 'supplier', trade_id: null }), allocation: null, verifiedAccount: null }))).toEqual([])
    expect(codes(ctx({ allocation: null }))).toContain('no_allocation')
    expect(codes(ctx({ bill: bill({ read_status: 'failed' }) }))).toContain('unreadable')
  })

  it('works out the amount before GST however it was given', () => {
    expect(exGstOf({ amount_ex_gst: null, gst: 10, amount_inc_gst: 110, amount_to_pay: null })).toBe(100)
    expect(exGstOf({ amount_ex_gst: null, gst: null, amount_inc_gst: 110, amount_to_pay: null })).toBe(100)
    expect(exGstOf({ amount_ex_gst: 100, gst: 10, amount_inc_gst: 110, amount_to_pay: 55 })).toBe(50)
  })
})

describe('the screen\'s totals', () => {
  it('adds up what\'s approved, due this week and past 14 days', () => {
    const t = totalsOf([
      { status: 'received', pay_by: '2026-12-20', amount_to_pay: null, amount_inc_gst: 100 },
      { status: 'approved', pay_by: '2026-12-30', amount_to_pay: 50, amount_inc_gst: 100 },
      { status: 'approved', pay_by: '2026-12-10', amount_to_pay: null, amount_inc_gst: 200 },
      { status: 'needs_matching', pay_by: '2027-01-02', amount_to_pay: null, amount_inc_gst: 10 },
      { status: 'rejected', pay_by: '2026-12-01', amount_to_pay: null, amount_inc_gst: 999 },
    ], '2026-12-19')
    expect(t).toEqual({ needsMatching: 1, needsApproval: 1, approvedCount: 2, approvedToPay: 250, dueThisWeek: 100, overdue: 200 })
  })
})

describe('editing and declining', () => {
  it('cleans an edit and refuses nonsense', () => {
    expect(cleanEdit({ amount_inc_gst: '$1,210.50', bank_bsb: '083-004', kind: 'deposit', invoice_date: '', ignored: 'x' }))
      .toEqual({ amount_inc_gst: 1210.5, bank_bsb: '083004', kind: 'deposit', invoice_date: null })
    expect(() => cleanEdit({ amount_ex_gst: 'lots' })).toThrow(BillError)
    expect(() => cleanEdit({ bank_account_number: '12' })).toThrow(/5 to 9 digits/)
  })

  it('says what was changed from the AI\'s reading', () => {
    expect(readChanges({ ai_reading: { kind: 'final', amount_inc_gst: 1100, invoice_number: '1043', bsb: '083004' }, kind: 'final', amount_inc_gst: 1210, invoice_number: '1043', bank_bsb: '083004' } as never))
      .toEqual(['amount inc gst: 1100 → 1210'])
  })

  it('drafts a polite reply to the trade', () => {
    const text = declineDraft({ invoice_number: '1043', supplier_name: 'Dave' }, 'Over the allocated amount', { allocation: 1000, jobNumber: 'IRC1086', address: '12 Smith St' })
    expect(text).toContain('invoice 1043 for IRC1086, 12 Smith St')
    expect(text).toContain('$1,000.00 + GST')
  })
})
