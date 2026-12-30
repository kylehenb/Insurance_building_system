import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Telling the insurer the insured has signed: who it goes to, the thread it
// replies in, what it says about the excess, and when it isn't sent.

type Row = Record<string, unknown>
const db: Record<string, Row[]> = {}
const inserted: Record<string, Row[]> = {}
function query(table: string) {
  const preds: ((r: Row) => boolean)[] = []
  let sort: { col: string; asc: boolean } | null = null
  const rows = () => {
    const out = (db[table] ?? []).filter(r => preds.every(p => p(r)))
    if (sort) { const { col, asc } = sort; out.sort((a, b) => String(a[col] ?? '').localeCompare(String(b[col] ?? '')) * (asc ? 1 : -1)) }
    return out
  }
  const b: Record<string, unknown> = {
    select: () => b,
    eq: (c: string, v: unknown) => { preds.push(r => r[c] === v); return b },
    neq: (c: string, v: unknown) => { preds.push(r => r[c] !== v); return b },
    in: (c: string, v: unknown[]) => { preds.push(r => v.includes(r[c])); return b },
    not: (c: string) => { preds.push(r => r[c] != null); return b },
    order: (col: string, o: { ascending?: boolean } = {}) => { sort = { col, asc: o.ascending !== false }; return b },
    limit: () => b,
    maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
    insert: async (row: Row) => { (inserted[table] ??= []).push(row); return { error: null } },
    upsert: async () => ({ error: null }),
    then: (res: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(res),
  }
  return b
}

const send = vi.fn()
const threadGet = vi.fn()
vi.mock('@/lib/gmail/client', () => ({ getGmailClient: () => ({ users: { messages: { send }, threads: { get: threadGet } } }) }))
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn() }))

const { sendInsurerSignedNotice, excessNoteFor } = await import('../email/insurer-notice')

const INSURER = 'mailer@insurer.test'
const request = { id: 'r1', tenant_id: 't1', job_id: 'j1', document_type: 'building_contract', signed_at: '2026-12-28T17:00:00Z' }
const notice = () => sendInsurerSignedNotice({ from: query } as never, { request, job: db.jobs[0], tenant: db.tenants[0] } as never)
const raw = () => Buffer.from(send.mock.calls[0][0].requestBody.raw, 'base64url').toString()
const comm = () => inserted.communications[0]
const email = (o: Row) => ({ tenant_id: 't1', job_id: 'j1', type: 'email', direction: 'inbound', from_email: INSURER, ...o })
const MONITOR = 'We will monitor for the excess payment and let you know if there are any issues.'

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('VERCEL_ENV', 'production')
  for (const k of Object.keys(inserted)) delete inserted[k]
  db.jobs = [{ id: 'j1', tenant_id: 't1', client_id: 'c1', job_type: 'insurance', job_number: 'IRC1', claim_number: 'CLM1', insured_name: 'Jane Citizen', property_address: '1 Example St', insurer: 'Insurer', order_sender_email: INSURER, order_sender_name: 'Casey Smith', phase: 'awaiting_signature', override_stage: null, excess: 500, excess_decision: 'collect' }]
  db.tenants = [{ id: 't1', name: 'IRC', trading_name: 'Repair Co', contact_email: 'office@irc.test', contact_phone: null, email_signature: null, email_signature_image_path: null, email_signature_image_width: null, email_signature_image_height: null }]
  db.clients = [{ id: 'c1', tenant_id: 't1', submission_email: INSURER, adjuster_submission_email: null }]
  db.invoices = [{ id: 'i1', tenant_id: 't1', job_id: 'j1', invoice_type: 'excess', status: 'sent', amount_inc_gst: 500, paid_date: null }]
  db.insurer_orders = []
  db.email_templates = []
  db.communications = [
    email({ thread_id: 'order', subject: 'New Quote Request CLM1', insurer_order_id: 'o1', created_at: '2026-10-01' }),
    email({ thread_id: 'auth', gmail_message_id: 'a1@mail', subject: 'Authorised Job  CLM1 Jane Citizen', created_at: '2026-12-01' }),
    email({ thread_id: 'remit', subject: 'Remittance advice CLM1', created_at: '2026-12-10' }),
    email({ thread_id: 'signer', subject: 'RE: Please sign your Scope of Works Authorisation', from_email: 'jane@home.test', created_at: '2026-12-20' }),
  ]
  send.mockResolvedValue({ data: { id: 'g1', threadId: 'auth' } })
  threadGet.mockResolvedValue({ data: { messages: [] } })
})
afterEach(() => { vi.unstubAllEnvs() })

describe('sendInsurerSignedNotice', () => {
  it('replies to the insurer\'s authorisation email with the document, the Perth date and the excess line', async () => {
    expect(await notice()).toEqual({ sent: true, to: INSURER })
    expect(send.mock.calls[0][0].requestBody.threadId).toBe('auth')
    expect(raw()).toContain('In-Reply-To: <a1@mail>')
    expect(raw()).toContain('Subject: Re: Authorised Job  CLM1 Jane Citizen')
    expect(raw()).not.toMatch(/^Cc:/m)
    expect(comm()).toMatchObject({ job_id: 'j1', direction: 'outbound', source: 'signing_insurer_notice', to_email: INSURER, thread_id: 'auth' })
    const text = String(comm().content)
    expect(text).toContain('Hi team,')
    // 17:00 UTC on the 28th is the 29th in Perth
    expect(text).toContain('The insured has signed the Building Contract for 1 Example St. It was signed on 29 Dec 2026.')
    expect(text).toContain(`We will now allocate trades for the repairs. ${MONITOR}`)
    expect(text).not.toMatch(/\{\w+\}/)
  })

  it('goes in the order thread when nothing was authorised by email', async () => {
    db.communications = db.communications.filter(c => c.thread_id === 'order')
    await notice()
    expect(send.mock.calls[0][0].requestBody.threadId).toBe('order')
    expect(raw()).toContain('Subject: Re: New Quote Request CLM1')
    expect(String(comm().content)).toContain('Hi Casey,')
  })

  it('goes as a new email when there is no thread at all', async () => {
    db.communications = []
    await notice()
    expect(send.mock.calls[0][0].requestBody.threadId).toBeUndefined()
    expect(raw()).toContain('Subject: Signed Building Contract - Claim CLM1 - Jane Citizen - 1 Example St')
  })

  it('answers the insurer who authorised it, copying in the adjuster who sent the order', async () => {
    db.jobs[0].order_sender_email = 'sam@adjuster.test'
    expect(await notice()).toEqual({ sent: true, to: `${INSURER}, sam@adjuster.test` })
    expect(raw()).toContain(`To: ${INSURER}`)
    expect(raw()).toContain('Cc: sam@adjuster.test')
  })

  it('leaves the excess out when none is being collected', async () => {
    db.jobs[0].excess_decision = 'cash_settlement'
    await notice()
    expect(String(comm().content)).toContain('We will now allocate trades for the repairs.')
    expect(String(comm().content).toLowerCase()).not.toContain('excess')
  })

  it('isn\'t sent on private or Midcity jobs, and leaves no note', async () => {
    db.jobs[0].job_type = 'private'
    expect((await notice()).sent).toBe(false)
    Object.assign(db.jobs[0], { job_type: 'insurance', insurer: 'Midcity' })
    expect((await notice()).sent).toBe(false)
    expect(send).not.toHaveBeenCalled()
    expect(inserted.communications).toBeUndefined()
  })

  it('isn\'t sent on a job on hold, closed or with no usable address, and says why on the job', async () => {
    const cases: [Row, RegExp][] = [
      [{ override_stage: 'on_hold' }, /on hold/],
      [{ override_stage: null, phase: 'closed' }, /closed/],
      [{ phase: 'awaiting_signature', client_id: null, order_sender_email: 'noreply@portal.test' }, /no email address/],
    ]
    for (const [change, reason] of cases) {
      Object.assign(db.jobs[0], change)
      delete inserted.communications
      expect(await notice()).toMatchObject({ sent: false, skipped: expect.stringMatching(reason) })
      expect(comm()).toMatchObject({ type: 'note', job_id: 'j1', content: expect.stringMatching(reason) })
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('never throws when Gmail fails, and leaves a note for the office', async () => {
    send.mockRejectedValue(new Error('boom'))
    expect(await notice()).toEqual({ sent: false, skipped: 'The email could not be sent' })
    expect(comm()).toMatchObject({ type: 'note' })
  })

  it('never writes to the insurer from a test copy of the app', async () => {
    for (const env of ['preview', 'development', '']) {
      vi.stubEnv('VERCEL_ENV', env)
      send.mockClear()
      db.jobs[0].order_sender_email = 'sam@adjuster.test'
      expect(await notice()).toEqual({ sent: true, to: 'office@irc.test' })
      const { requestBody } = send.mock.calls[0][0]
      expect(requestBody.threadId).toBeUndefined()
      expect(raw()).toMatch(/^To: office@irc\.test/m)
      expect(raw()).not.toMatch(/^Cc:/m)
    }
  })
})

describe('excessNoteFor', () => {
  const inv = (o: Row = {}) => ({ id: 'i', ref: 'R', amountIncGst: 500, status: 'sent', issuedDate: null, paidDate: null, ...o })
  const note = (decision: string | null, invoices: Row[], applies = true) => excessNoteFor({ applies, decision, invoices } as never)
  it('monitors an invoiced excess, and never calls it unpaid', () => {
    expect(note('collect', [inv()])).toBe(MONITOR)
    expect(note(null, [inv()])).toBe(MONITOR)
  })
  it('says received once paid', () => {
    expect(note('collect', [inv({ paidDate: '2026-12-01' })])).toMatch(/received/)
    expect(note('already_paid', [])).toMatch(/received/)
  })
  it('says nothing when there is none to collect, it is waived, or only a draft exists', () => {
    expect(note('nil', [])).toBe('')
    expect(note('insurer_waived', [inv()])).toBe('')
    expect(note('collect', [inv({ status: 'draft' })])).toBe('')
    expect(note('collect', [inv()], false)).toBe('')
  })
})
