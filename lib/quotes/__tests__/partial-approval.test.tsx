import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import * as fx from '@/lib/__tests__/print-documents.fixture'
import { ScopeDocument } from '@/components/documents/ScopeDocument'
import { loadScopePrintData } from '@/lib/documents/print-data'
import { loadQuoteDocumentData } from '@/lib/documents/quote-document-data'
import { approvedQuoteTotal } from '../approved'

// One job, end to end: a 13-item quote the insurer approved without its two
// carpet lines, beside two quotes approved in full. The declined lines must
// not reach the approved amount, the scope, or what goes for signature.

const db: Record<string, Row[]> = {}
const service = fakeSupabase(db) as never
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service }))
vi.mock('@/lib/excess/server', () => ({ loadExcessContext: async () => ({ applies: false }) }))
const { getSendDialogDefaults, quoteCoverage } = await import('@/lib/signing/service')

const job = fx.printJob()
const tenant = fx.printTenant()
const ctx = { supabase: service, tenantId: tenant.id }
const line = (id: string, quote: string, total: number, over: Row = {}): Row => ({
  ...fx.printScopeItems()[0], id, tenant_id: tenant.id, quote_id: quote, item_type: null, room: 'Bathroom', item_description: `Works ${id}.`,
  qty: 1, line_total: total, approval_status: 'pending', preliminary_formula: null, sort_order: 1, ...over,
})
const quote = (id: string, over: Row = {}): Row => ({
  ...fx.printQuote(), id, tenant_id: tenant.id, job_id: job.id, quote_ref: `Q-${id}`, status: 'approved', is_active_version: true,
  markup_pct: 0.2, gst_pct: 0.1, approved_amount: null, total_amount: null, notes: null, room_order: null, ...over,
})

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k]
  db.jobs = [job as unknown as Row]
  db.tenants = [tenant as unknown as Row]
  // The third quote still has the full amount saved, as it did before the fix
  db.quotes = [quote('1'), quote('2'), quote('3', { status: 'partially_approved', approved_amount: 4857.6 })]
  const third = [260, 800, 420, 100, 40, 360, 130, 350, 340, 50, 30].map((t, i) => line(`3-${i}`, '3', t, { approval_status: 'approved', sort_order: i }))
  db.scope_items = [
    line('1-a', '1', 8611.35), line('2-a', '2', 2997), ...third,
    line('3-x', '3', 600, { approval_status: 'declined', item_description: 'Remove carpet and underlay.', sort_order: 4 }),
    line('3-y', '3', 200, { approval_status: 'declined', item_description: 'Remove carpet and underlay.', sort_order: 11 }),
  ]
  db.signing_requests = []
})

describe('a partly approved quote', () => {
  it('scope of works: the 11 approved items, numbered 1 to 11, no carpet', async () => {
    const data = await loadScopePrintData(['3'], ctx)
    expect(data.scopeItems).toHaveLength(11)
    const html = renderToStaticMarkup(<ScopeDocument {...data} />)
    expect(html).not.toMatch(/carpet/i)
    const numbers = [...html.matchAll(/<tr[^>]*><td[^>]*>(\d+)<\/td>/g)].map(m => Number(m[1]))
    expect(numbers).toEqual(Array.from({ length: 11 }, (_, i) => i + 1))
  })

  it('scope of works for a quote not decided on yet, or approved in full, shows every item', async () => {
    db.quotes[2].status = 'sent'
    expect((await loadScopePrintData(['3'], ctx)).scopeItems).toHaveLength(13)
    expect((await loadScopePrintData(['1'], ctx)).scopeItems).toHaveLength(1)
  })

  it('signing document: approved items and total only', async () => {
    const data = await loadQuoteDocumentData(job.id, ['3'], ctx, { requireApproved: true })
    expect(data.scopeItems).toHaveLength(11)
    expect(data.totalInclGst).toBe(3801.6)
    expect(data.quotes.map(q => [q.id, q.approved_amount])).toEqual([['3', 3801.6]])
  })

  it('send for signature suggests the quotes not covered by an open or signed request', async () => {
    const actor = { tenantId: tenant.id, userId: 'u1' }
    db.signing_requests = [{ id: 'r1', tenant_id: tenant.id, job_id: job.id, status: 'viewed', expires_at: '2999-01-01T00:00:00Z', quote_ids: ['3'] }]
    const open = await getSendDialogDefaults(actor, job.id)
    expect(open.suggestedQuoteIds).toEqual(['1', '2'])
    expect(open.suggestedDocumentType).toBe('building_contract')
    expect(open.quotes.find(q => q.id === '3')).toMatchObject({ totalInclGst: 3801.6, coveredBy: { requestId: 'r1', status: 'open' } })

    db.signing_requests = [{ ...db.signing_requests[0], status: 'signed', quote_ids: ['1', '2'] }]
    const signed = await getSendDialogDefaults(actor, job.id)
    expect(signed).toMatchObject({ suggestedQuoteIds: ['3'], suggestedDocumentType: 'scope_of_works', suggestedTotalInclGst: 3801.6 })
  })

  it('cancelled and expired requests cover nothing', () => {
    const base = { id: 'r', quote_ids: ['3'], expires_at: '2020-01-01T00:00:00Z' }
    expect(quoteCoverage([{ ...base, status: 'revoked' }, { ...base, status: 'sent' }, { ...base, status: 'draft' }]).size).toBe(0)
  })
})

describe('approvedQuoteTotal', () => {
  const q = { status: 'partially_approved', markup_pct: 0.2, gst_pct: 0.1, approved_amount: 1, total_amount: null }
  const item = (line_total: number, approval_status: string | null, preliminary_formula: string | null = null) =>
    ({ line_total, approval_status, preliminary_formula, qty: 1, room: preliminary_formula ? 'Preliminaries' : 'Kitchen' })

  it('prices approved preliminaries again on what is left', () => {
    // CTF levy is 0.2% of the works: $200 on $100,000, $120 on the $60,000 approved
    const items = [item(60000, 'approved'), item(40000, 'declined'), item(200, 'approved', 'ctf')]
    expect(approvedQuoteTotal(q, items)).toBe(Math.round(60120 * 1.2 * 1.1 * 100) / 100)
  })

  it('leaves out declined preliminaries, and items not marked approved on a partly approved quote', () => {
    expect(approvedQuoteTotal(q, [item(1000, 'approved'), item(500, 'pending'), item(700, 'declined', 'hii')])).toBe(1320)
  })

  it('approved in full: every item at its saved price; a quote with no items keeps its recorded amount', () => {
    const full = { ...q, status: 'approved' }
    expect(approvedQuoteTotal(full, [item(1000, 'pending'), item(750, null, 'hii')])).toBe(2310)
    expect(approvedQuoteTotal({ ...full, approved_amount: 5000 }, [])).toBe(5000)
  })
})
