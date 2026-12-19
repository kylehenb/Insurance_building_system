import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Supplier statements (§28.11): spotting one on an email, reading the model's
// reply, comparing it with the bills, the to-do for what to chase, and the
// email intake sending a trade's statement to the check instead of making a bill.

vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))
vi.mock('@/lib/activity/log', () => ({ recordSystemEvent: vi.fn(async () => {}) }))
const followUps: Row[] = []
vi.mock('@/lib/actions/followups', () => ({ createFollowUp: vi.fn(async (_db: unknown, _t: string, _u: unknown, input: Row) => { followUps.push(input); return { id: 'card1' } }) }))
let statementReading: Record<string, unknown> = {}
vi.mock('@google/genai', () => ({
  GoogleGenAI: class { models = { generateContent: async () => ({ text: JSON.stringify(statementReading) }) } },
}))
vi.mock('@/lib/health/ai-usage', () => ({ trackAi: (_m: unknown, fn: () => unknown) => fn() }))
const readBillFile = vi.fn()
vi.mock('../read', async importOriginal => ({ ...(await importOriginal<typeof import('../read')>()), readBillFile: (...a: unknown[]) => readBillFile(...a) }))

const { looksLikeStatement, toStatementReading, compareStatement, statementTodoNote, normNumber, intakeStatement } = await import('../statements')
const { intakeBillsFromEmail } = await import('../intake')

const bill = (o: Row) => ({ id: crypto.randomUUID(), invoice_number: null, invoice_date: '2026-11-10', status: 'received', amount_inc_gst: 100, amount_to_pay: null, paid_at: null, ...o }) as never

describe('statements', () => {
  it('spots a statement on an email but not an invoice', () => {
    expect(looksLikeStatement({ subject: 'Your November statement' }, { filename: 'scan.pdf', mimeType: 'application/pdf' })).toBe(true)
    expect(looksLikeStatement({ subject: 'Hi' }, { filename: 'Statement_Nov.pdf', mimeType: 'application/pdf' })).toBe(true)
    expect(looksLikeStatement({ subject: 'Statement and invoice' }, { filename: 'Invoice 1043.pdf', mimeType: 'application/pdf' })).toBe(false)
    expect(looksLikeStatement({ subject: 'Invoice 1043' }, { filename: 'INV1043.pdf', mimeType: 'application/pdf' })).toBe(false)
  })

  it('reads the model\'s reply, dropping junk', () => {
    const r = toStatementReading({ is_statement: true, supplier_name: 'Bunnings', statement_date: '2026-11-30', closing_balance: '1,234.50', lines: [{ type: 'invoice', number: 'INV-001', amount: '$500', outstanding: 500 }, { type: 'bogus', amount: -20 }, {}] })
    expect(r.closing_balance).toBe(1234.5)
    expect(r.lines).toEqual([{ type: 'invoice', number: 'INV-001', date: null, amount: 500, outstanding: 500 }, { type: 'invoice', number: null, date: null, amount: 20, outstanding: null }])
    expect(normNumber('Tax Invoice #00123')).toBe('123')
    expect(normNumber('INV-0123')).toBe('123')
  })

  it('finds missing, differing, declined, paid-but-owing and unlisted invoices', () => {
    const bills = [
      bill({ invoice_number: '101', amount_inc_gst: 500 }),
      bill({ invoice_number: '102', amount_inc_gst: 300 }),
      bill({ invoice_number: '103', status: 'rejected' }),
      bill({ invoice_number: '104', status: 'paid', paid_at: '2026-11-20' }),
      bill({ invoice_number: '105', status: 'approved', amount_inc_gst: 80 }),
      bill({ invoice_number: '199', status: 'approved', invoice_date: '2026-12-15' }),
    ]
    const res = compareStatement([
      { type: 'invoice', number: 'INV101', date: null, amount: 500, outstanding: null },
      { type: 'invoice', number: '102', date: null, amount: 330, outstanding: null },
      { type: 'invoice', number: '103', date: null, amount: 100, outstanding: 100 },
      { type: 'invoice', number: '104', date: null, amount: 100, outstanding: 100 },
      { type: 'invoice', number: '106', date: null, amount: 75, outstanding: 75 },
      { type: 'invoice', number: '107', date: null, amount: 75, outstanding: 0 },
      { type: 'payment', number: null, date: null, amount: 1000, outstanding: null },
    ], bills, '2026-11-30')
    const by = Object.fromEntries(res.map(r => [r.number, r.status]))
    expect(by).toEqual({ INV101: 'ok', '102': 'amount_differs', '103': 'declined_listed', '104': 'paid_listed', '106': 'missing', '105': 'not_on_statement' })
    const note = statementTodoNote('Bunnings', '2026-11-30', res)!
    expect(note).toMatch(/^Statement from Bunnings \(2026-11-30\): ask for copies of invoice 106/)
    expect(note).toContain('their statement says $330.00, IRC\'s copy says $300.00')
    expect(statementTodoNote('X', null, res.filter(r => r.status === 'ok'))).toBeNull()
  })
})

describe('statement intake', () => {
  const tables: Record<string, Row[]> = {}
  const db = fakeSupabase(tables) as never
  beforeEach(() => {
    for (const k of Object.keys(tables)) delete tables[k]
    followUps.length = 0
    process.env.GEMINI_API_KEY = 'test'
    tables.trades = [{ id: 'ta', tenant_id: 't1', business_name: 'Dave\'s Plumbing', contact_email: 'dave@daveplumbing.com.au', abn: null, entity_name: null }]
    tables.bills = [{ id: 'b1', tenant_id: 't1', trade_id: 'ta', invoice_number: '1043', invoice_date: '2026-11-02', status: 'approved', amount_inc_gst: 1100, amount_to_pay: null }]
    tables.supplier_statements = []
    tables.communications = [{ id: 'c1', tenant_id: 't1', thread_id: 'thr1' }]
    statementReading = { is_statement: true, supplier_name: 'Dave\'s Plumbing', statement_date: '2026-11-30', closing_balance: 1650, lines: [{ type: 'invoice', number: '1043', amount: 1100 }, { type: 'invoice', number: '1050', amount: 550 }] }
  })

  it('a trade\'s emailed statement is checked, not made into a bill, and raises a to-do on its thread', async () => {
    const out = await intakeBillsFromEmail(db, 't1',
      { communicationId: 'c1', gmailMessageId: 'g1', receivedAt: null, subject: 'Statement November', fromEmail: 'dave@daveplumbing.com.au', fromName: 'Dave', bodyText: '' },
      [{ filename: 'statement.pdf', mimeType: 'application/pdf', data: Buffer.from('pdf').toString('base64'), storagePath: 'tenants/t1/comms/c1/statement.pdf' }], null)
    expect(out.billIds).toEqual([])
    expect(out.skipped).toEqual([{ filename: 'statement.pdf', reason: 'statement' }])
    expect(readBillFile).not.toHaveBeenCalled()
    const [s] = tables.supplier_statements
    expect(s).toMatchObject({ trade_id: 'ta', supplier_name: 'Dave\'s Plumbing', problem_count: 1, status: 'to_review', todo_card_id: 'card1' })
    expect(followUps[0]).toMatchObject({ jobId: null, threadId: 'thr1', who: 'dave@daveplumbing.com.au', todo: { mode: 'do' } })
    expect(followUps[0].note).toMatch(/ask for copies of invoice 1050/)
  })

  it('a statement that all matches is filed as checked with no to-do; the same file isn\'t read twice', async () => {
    statementReading = { ...statementReading, lines: [{ type: 'invoice', number: '1043', amount: 1100 }] }
    const src = { email: { subject: 'Statement', fromEmail: 'dave@daveplumbing.com.au', bodyText: '', communicationId: null, gmailMessageId: null }, file: { filename: 's.pdf', mimeType: 'application/pdf', data: Buffer.from('x'), storagePath: 'p1' } }
    const s = await intakeStatement(db, 't1', src)
    expect(s).toMatchObject({ problem_count: 0, status: 'reviewed', todo_card_id: null })
    expect(followUps).toHaveLength(0)
    const again = await intakeStatement(db, 't1', src)
    expect(again!.id).toBe(s!.id)
    expect(tables.supplier_statements).toHaveLength(1)
  })
})
