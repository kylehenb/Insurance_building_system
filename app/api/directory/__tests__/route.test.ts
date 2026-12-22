import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// The Trades and Clients pages' Add, edit and Delete: the session's tenant,
// jobs.edit or records.delete, logged under the matching tool's name.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)
let me: { tenantId: string; userId: string } | null
let refused: string[] = []
const recorded: Row[] = []

vi.mock('@/lib/auth/session', () => ({ sessionUser: async () => me, unauthorized: () => new Response('{}', { status: 401 }) }))
vi.mock('@/lib/permissions/http', () => ({ permissionDenied: async (_t: string, _u: string, a: string) => (refused.includes(a) ? new Response('{}', { status: 403 }) : null) }))
vi.mock('@/lib/activity/log', () => ({ recordOperation: async (p: Row) => { recorded.push(p) } }))
vi.mock('@/lib/mail/sync', () => ({ mailDb: () => db }))

const { POST } = await import('../[kind]/route')
const { PATCH, DELETE } = await import('../[kind]/[id]/route')
const ID = '11111111-2222-4333-8444-555555555555'
const req = (method: string, body?: unknown) => new Request('https://app.test/api/directory', { method, body: body ? JSON.stringify(body) : undefined }) as never
const one = (kind = 'trade', id = ID) => ({ params: Promise.resolve({ kind, id }) })
const add = (values: Row, extra: Row = {}, kind = 'trade') => POST(req('POST', { values, ...extra }), { params: Promise.resolve({ kind }) })

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.trades = [{ id: ID, tenant_id: 't1', business_name: 'Ace', primary_trade: 'Plumber', contact_mobile: '0400 000 000', status: 'active' }]
  me = { tenantId: 't1', userId: 'u1' }
  refused = []
  recorded.length = 0
})

describe('/api/directory', () => {
  it('adds, and asks before adding a duplicate', async () => {
    expect((await add({ business_name: 'Bee', trade_specialties: ['Plumber'] })).status).toBe(200)
    const dup = await add({ business_name: 'ace' })
    expect(dup.status).toBe(409)
    expect((await dup.json()).code).toBe('duplicate')
    expect((await add({ business_name: 'ace' }, { allowDuplicate: true })).status).toBe(200)
    expect(recorded.map(r => r.event)).toEqual(['add_business', 'add_business'])
  })

  it('never lets the request choose the tenant or other columns', async () => {
    expect((await add({ business_name: 'Bee', tenant_id: 't2' })).status).toBe(400)
    expect((await PATCH(req('PATCH', { values: { accounting_contact_id: 'x' } }), one())).status).toBe(400)
  })

  it('changes and logs only a real change', async () => {
    expect((await (await PATCH(req('PATCH', { values: { contact_mobile: '0400 111 111', status: 'active' } }), one())).json()).changed).toEqual(['mobile'])
    await PATCH(req('PATCH', { values: { status: 'active' } }), one())
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ action: 'jobs.edit', operation: 'business.save', event: 'update_business' })
  })

  it('deletes one on nothing, and says why it can\'t otherwise', async () => {
    tables.bills = [{ id: 'b1', tenant_id: 't1', trade_id: ID }]
    const res = await DELETE(req('DELETE'), one())
    expect(res.status).toBe(409)
    expect((await res.json()).error).toContain('1 incoming invoice')
    tables.bills = []
    expect((await DELETE(req('DELETE'), one())).status).toBe(200)
    expect(tables.trades).toHaveLength(0)
    expect(recorded).toEqual([expect.objectContaining({ action: 'records.delete', event: 'delete_business' })])
  })

  it('refuses without the permission, a session, the right tenant or a known kind', async () => {
    refused = ['records.delete']
    expect((await DELETE(req('DELETE'), one())).status).toBe(403)
    refused = ['jobs.edit']
    expect((await PATCH(req('PATCH', { values: { notes: 'x' } }), one())).status).toBe(403)
    refused = []
    me = { tenantId: 't2', userId: 'u2' }
    expect((await DELETE(req('DELETE'), one())).status).toBe(404)
    expect((await DELETE(req('DELETE'), one('users'))).status).toBe(404)
    me = null
    expect((await add({ business_name: 'Bee' })).status).toBe(401)
    expect(tables.trades).toHaveLength(1)
  })
})
