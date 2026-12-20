import { describe, it, expect, vi, beforeEach } from 'vitest'

// Clearance certificate tools: the job's TCC filled in from flat call
// details, previewed and sent through the document tools (the TCC dialog's
// own send).

type Row = Record<string, unknown>
const db: Record<string, Row[]> = {}

function query(table: string) {
  const preds: ((r: Row) => boolean)[] = []
  const apply = () => (db[table] ?? []).filter(r => preds.every(p => p(r)))
  const b: Record<string, unknown> = {
    select: () => b,
    eq: (c: string, v: unknown) => { preds.push(r => r[c] === v); return b },
    ilike: (c: string, p: string) => { preds.push(r => String(r[c]).toLowerCase() === p.toLowerCase()); return b },
    limit: () => b,
    order: () => b,
    maybeSingle: async () => ({ data: apply()[0] ?? null, error: null }),
    then: (res: (v: unknown) => unknown) => Promise.resolve({ data: apply(), error: null }).then(res),
  }
  return b
}

const previewRun = vi.fn()
const sendRun = vi.fn()
vi.mock('@/lib/mcp/tools/documents', () => ({
  getDocumentEmail: { run: (...a: unknown[]) => previewRun(...a) },
  sendDocuments: { run: (...a: unknown[]) => sendRun(...a) },
}))

const { getClearanceCertificate, sendClearanceCertificate } = await import('../tools/clearance')

const ctx = { supabase: { from: query } as never, tenantId: 't1', userId: 'u1' }

beforeEach(() => {
  vi.clearAllMocks()
  db.jobs = [{ id: 'j1', tenant_id: 't1', job_number: 'IRC1001', property_address: '123 Test Street', insured_name: 'Smith' }]
  db.quotes = [
    { id: 'q2', tenant_id: 't1', job_id: 'j1', status: 'approved', is_active_version: true, created_at: '2026-10-12' },
  ]
  db.users = [{ id: 'u1', tenant_id: 't1', name: 'Kyle Bindon' }]
  previewRun.mockResolvedValue({
    text: 'To: claims@insurer.example.\nAttachments: Telephone Clearance Certificate TCC-IRC1001.\nWarnings: Telephone Clearance Certificate TCC-IRC1001 was already emailed on 1 December to claims@insurer.example.\nSubject: TCC\nBody:\nHi team',
    data: { to: 'claims@insurer.example', cc: null, subject: 'TCC', body: 'Hi team', warnings: ['Telephone Clearance Certificate TCC-IRC1001 was already emailed on 1 December to claims@insurer.example.'] },
  })
  sendRun.mockResolvedValue({ text: 'Emailed Telephone Clearance Certificate TCC-IRC1001 to claims@insurer.example.', data: { sent_to: 'claims@insurer.example' } })
})

describe('get_clearance_certificate', () => {
  it('fills in the certificate from the call and previews its email', async () => {
    const res = await getClearanceCertificate.run(
      { job_number: 'irc 1001', date_contacted: '2026-12-18', time_contacted: '10:15', contact_method: 'Email', completed_by: 'Sam' }, ctx)
    const document = { kind: 'tcc', id: 'q2', tcc: { date: '18 December 2026', time: '10:15 AM', method: 'Email', completedBy: 'Sam' } }
    expect(previewRun).toHaveBeenCalledWith({ documents: [document] }, ctx)
    expect(res.text).toContain('Clearance certificate for IRC1001, 123 Test Street: Email on 18 December 2026 at 10:15 AM, completed by Sam.')
    expect(res.text).toContain('was already emailed on 1 December')
    expect(res.text.match(/Warnings:/g)).toHaveLength(1)
    expect(res.data).toMatchObject({ to: 'claims@insurer.example', subject: 'TCC', body: 'Hi team', document, defaulted: [] })
  })

  it('defaults to today, now, a phone call by the user, and flags it', async () => {
    const res = await getClearanceCertificate.run({ job_number: 'IRC1001' }, ctx)
    const data = res.data as { call: Record<string, string>; defaulted: string[]; warnings: string[] }
    expect(data.call).toMatchObject({ method: 'Phone call', completedBy: 'Kyle Bindon' })
    expect(data.call.date).toMatch(/^\d{1,2} [A-Z][a-z]+ \d{4}$/)
    expect(data.defaulted).toEqual(['date', 'time', 'method', 'completedBy'])
    expect(data.warnings[0]).toMatch(/^Filled in by default: date .*contact method Phone call, completed by Kyle Bindon/)
  })

  it('says when no one is named on the call', async () => {
    db.users = []
    const res = await getClearanceCertificate.run({ job_number: 'IRC1001' }, ctx)
    expect(res.text).toContain('No one is named as completing the call')
  })

  it('needs the job and a quote', async () => {
    expect((await getClearanceCertificate.run({ job_number: 'IRC9999' }, ctx)).isError).toBe(true)
    db.quotes = []
    const res = await getClearanceCertificate.run({ job_number: 'IRC1001' }, ctx)
    expect(res.isError).toBe(true)
    expect(res.text).toContain('has no quote')
    expect(previewRun).not.toHaveBeenCalled()
  })
})

describe('send_clearance_certificate', () => {
  it('sends the filled-in certificate as the job\'s TCC, passing on the email changes', async () => {
    const res = await sendClearanceCertificate.run(
      { job_number: 'IRC1001', date_contacted: '20 December 2026', time_contacted: '3pm', contact_method: 'Phone call', to: 'adjuster@example.com', resend: true }, ctx)
    expect(sendRun).toHaveBeenCalledWith({
      documents: [{ kind: 'tcc', id: 'q2', tcc: { date: '20 December 2026', time: '3:00 PM', method: 'Phone call', completedBy: 'Kyle Bindon' } }],
      to: 'adjuster@example.com',
      resend: true,
    }, ctx)
    expect(res.text).toContain('Emailed Telephone Clearance Certificate TCC-IRC1001')
    expect(res.text).toContain('Certificate: Phone call on 20 December 2026 at 3:00 PM, completed by Kyle Bindon.')
  })

  it('passes on a refusal from the send as it is', async () => {
    sendRun.mockResolvedValue({ text: 'Not sent: a repeat.', isError: true })
    const res = await sendClearanceCertificate.run({ job_number: 'IRC1001' }, ctx)
    expect(res).toEqual({ text: 'Not sent: a repeat.', isError: true })
  })

  it('needs the send-documents permission; the preview is read-only', () => {
    expect(sendClearanceCertificate.permission).toBe('send.documents')
    expect(getClearanceCertificate.annotations.readOnlyHint).toBe(true)
  })
})
