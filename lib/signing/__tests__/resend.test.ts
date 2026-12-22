import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Resending: the document is made again from what's approved now, swapped in
// together with the new link, and put back if the email doesn't go.

const db: Record<string, Row[]> = {}
const files = new Map<string, unknown>()
const service = Object.assign(fakeSupabase(db), {
  storage: { from: () => ({
    upload: async (path: string, data: unknown) => { files.set(path, data); return { error: null } },
    remove: async (paths: string[]) => { paths.forEach(p => files.delete(p)); return { error: null } },
  }) },
})
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service }))
const generate = vi.fn()
vi.mock('@/lib/signing/documents/registry', () => ({ getSigningDocumentType: (key: string) => ({ key, fields: [], generate }) }))
vi.mock('@/lib/signing/pdf/locate-fields', () => ({
  FieldLocationError: class extends Error {},
  locateSignatureFields: async (pdf: Uint8Array) => ({ pdf, fields: [{ id: 'f', signature: { page: 0 } }] }),
}))
vi.mock('@/lib/pdf/render-pdf-pages', () => ({ renderPdfPages: async () => [{ image: Buffer.from('png'), contentType: 'image/png', widthPt: 1, heightPt: 1 }] }))
const email = vi.fn()
vi.mock('@/lib/signing/email/messages', () => ({ SigningEmailError: class extends Error {}, sendSigningRequestEmail: (...a: unknown[]) => email(...a) }))
const { InHouseSigningProvider } = await import('../in-house/provider')

const OLD = 'tenants/t1/signing/r1/source.pdf'
const actor = { tenantId: 't1', userId: 'u1' }
const provider = new InHouseSigningProvider()
const made = (totalInclGst: number) => ({ pdf: Buffer.from('new pdf'), title: 'New title', display: [], totalInclGst })

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  files.clear()
  files.set(OLD, 'old pdf')
  db.jobs = [{ id: 'j1', tenant_id: 't1' }]
  db.tenants = [{ id: 't1' }]
  db.signing_events = [{ tenant_id: 't1', request_id: 'r1', event: 'created', created_at: '2026-01-01', metadata: { totalInclGst: 4857.6 } }]
  db.signing_requests = [{
    id: 'r1', tenant_id: 't1', job_id: 'j1', document_type: 'scope_of_works', document_title: 'Old title', quote_ids: ['q3'], status: 'viewed',
    viewed_at: '2026-12-02T00:00:00Z', expires_at: '2999-01-01T00:00:00Z', token_hash: 'old', signer_name: 'A', signer_email: 'a@example.com',
    source_pdf_path: OLD, source_pdf_sha256: 'old', fields: [], display_content: [], signing_locked_at: null, reminder_count: 0,
  }]
  generate.mockResolvedValue(made(3801.6))
  email.mockResolvedValue({ gmailId: 'g1' })
})

describe('resending a signing request', () => {
  it.each([['resend', { resend: true }], ['reminder', { reminder: true }]])('%s: emails the document as approved now', async (_name, options) => {
    await provider.send(actor, 'r1', options)
    const row = db.signing_requests[0]
    expect(generate).toHaveBeenCalledWith(expect.anything(), { jobId: 'j1', quoteIds: ['q3'] })
    expect(row).toMatchObject({ document_title: 'New title' })
    expect(row.source_pdf_path).toMatch(/^tenants\/t1\/signing\/r1\/versions\/[0-9a-f-]{36}\/source\.pdf$/)
    expect(row.source_pdf_sha256).not.toBe('old')
    expect(email.mock.calls[0][1].request.source_pdf_path).toBe(row.source_pdf_path)
    // The page images sit beside it, and the earlier version is kept
    expect([...files.keys()]).toEqual([OLD, row.source_pdf_path, String(row.source_pdf_path).replace('source.pdf', 'pages/page-1.png')])
    expect(db.signing_events.at(-1)!.metadata).toMatchObject({ totalInclGst: 3801.6 })
  })

  it('puts the old document and link back when the email fails', async () => {
    email.mockRejectedValue(new Error('down'))
    await expect(provider.send(actor, 'r1', { resend: true })).rejects.toThrow(/Nothing was changed/)
    expect(db.signing_requests[0]).toMatchObject({ source_pdf_path: OLD, source_pdf_sha256: 'old', token_hash: 'old', document_title: 'Old title' })
    expect([...files.keys()]).toEqual([OLD])
  })

  it('won’t swap the document while it is being signed', async () => {
    db.signing_requests[0].signing_locked_at = new Date().toISOString()
    await expect(provider.send(actor, 'r1', { resend: true })).rejects.toThrow(/changed while sending/)
    expect(db.signing_requests[0].source_pdf_path).toBe(OLD)
    expect([...files.keys()]).toEqual([OLD])
    expect(email).not.toHaveBeenCalled()
  })

  it('refuses an authorisation that has since gone over $7,500, unless it was sent that way', async () => {
    generate.mockResolvedValue(made(9000))
    await expect(provider.send(actor, 'r1', { resend: true })).rejects.toThrow(/needs a Building Contract/)
    expect([...files.keys()]).toEqual([OLD])
    db.signing_events[0].metadata = { totalInclGst: 8000 }
    await provider.send(actor, 'r1', { resend: true })
    expect(email).toHaveBeenCalledTimes(1)
  })
})
