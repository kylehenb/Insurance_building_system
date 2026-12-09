import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Approving, declining or sending a quote in the app is a workflow moment: it
// goes in the who-did-what log named as by voice (approve_quote / update_quote),
// with the old and new status, so the learning module sees it however it was done.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)
const recorded: Row[] = []

vi.mock('@/lib/auth/session', () => ({ sessionUser: async () => ({ tenantId: 't1', userId: 'u1' }), unauthorized: () => new Response('{}', { status: 401 }) }))
vi.mock('@/lib/permissions/http', () => ({ permissionDenied: async () => null }))
vi.mock('@/lib/activity/log', () => ({ recordActivity: async (p: Row) => { recorded.push(p) } }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => db }))
vi.mock('@/lib/quotes/service', () => ({
  APPROVED_QUOTE_STATUSES: ['approved', 'partially_approved'],
  QuoteEditError: class extends Error { status = 400 },
  updateQuote: async (_db: unknown, _t: string, id: string, updates: Row) => {
    const q = tables.quotes.find(r => r.id === id)!
    Object.assign(q, updates, updates.status === 'approved' ? { approved_amount: 12500 } : {})
    return { ...q }
  },
}))

const { PATCH } = await import('../[quoteId]/route')
const patch = (body: Row) => PATCH(
  new Request('https://app.test/api/quotes/q1', { method: 'PATCH', body: JSON.stringify(body) }) as never,
  { params: Promise.resolve({ quoteId: 'q1' }) },
)

beforeEach(() => {
  recorded.length = 0
  tables.quotes = [{ id: 'q1', tenant_id: 't1', job_id: 'j1', quote_ref: 'Q-1068', status: 'sent', approved_amount: null }]
})

describe('PATCH /api/quotes/[quoteId] status', () => {
  it('logs an approval as approve_quote, with the amount and the status it came from', async () => {
    const res = await patch({ status: 'approved', is_locked: true })
    expect(res.status).toBe(200)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({
      tenantId: 't1', userId: 'u1', action: 'jobs.edit', via: 'app', jobId: 'j1', event: 'approve_quote',
      facts: { quote_id: 'q1', quote_ref: 'Q-1068', from: 'sent', to: 'approved', approved_amount: 12500 },
    })
    expect(recorded[0].summary).toBe('Quote Q-1068 approved ($12,500.00)')
  })

  it('logs a decline as update_quote', async () => {
    await patch({ status: 'rejected' })
    expect(recorded[0]).toMatchObject({ event: 'update_quote', facts: { from: 'sent', to: 'rejected' }, summary: 'Quote Q-1068 declined' })
  })

  it('logs nothing when the status did not change, or was not part of the edit', async () => {
    await patch({ status: 'sent' })
    await patch({ notes: 'Updated scope' })
    expect(recorded).toHaveLength(0)
  })
})
