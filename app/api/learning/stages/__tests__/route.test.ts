import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Accept / Not yet on IRC's offers: the session's tenant and user, permission
// settings.edit, known kinds only, logged.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)
let me: { tenantId: string; userId: string } | null = { tenantId: 't1', userId: 'u1' }
let denied: Response | null = null
const recorded: unknown[] = []

vi.mock('@/lib/auth/session', () => ({ sessionUser: async () => me, unauthorized: () => new Response('{}', { status: 401 }) }))
vi.mock('@/lib/permissions/http', () => ({ permissionDenied: async () => denied }))
vi.mock('@/lib/permissions/resolve', () => ({ permissionLevel: async () => 'allowed' }))
vi.mock('@/lib/activity/log', () => ({ recordOperation: async (p: unknown) => { recorded.push(p) } }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => db, createClient: async () => db }))
vi.mock('@/lib/mail/sync', () => ({ mailDb: () => db, getMailbox: async () => ({ id: 'mb1' }) }))
vi.mock('@/lib/mcp/tools', () => ({ MCP_TOOLS: [] }))

const { GET, POST } = await import('../route')
const post = (body: unknown) => POST(new Request('https://app.test/api/learning/stages', { method: 'POST', body: JSON.stringify(body) }) as never)
const offer = (type: string, to: string) => ({ tenant_id: 't1', situation_type: type, stage: to === 'alone' ? 'supervised' : 'watch', offered_at: '2026-12-20T00:00:00Z', offered_stage: to, note: `Offer for ${type}` })

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  me = { tenantId: 't1', userId: 'u1' }
  denied = null
  recorded.length = 0
  tables.card_stages = [offer('book_trades', 'supervised'), { tenant_id: 't2', situation_type: 'invoicing', stage: 'watch', offered_at: '2026-12-20T00:00:00Z', offered_stage: 'supervised', note: 'other office' }]
  tables.card_guesses = []
})

describe('/api/learning/stages', () => {
  it('lists the open offers for this office only', async () => {
    const body = await (await GET()).json()
    expect(body.canChange).toBe(true)
    expect(body.offers).toEqual([{ type: 'book_trades', label: expect.any(String), to: 'supervised', text: 'Offer for book_trades' }])
    expect(body.stages).toHaveLength(14)
  })

  it('Accept moves the kind up as the signed-in user, logged', async () => {
    const res = await post({ kind: 'book_trades', accept: true })
    expect(res.status).toBe(200)
    expect((await res.json()).text).toMatch(/prepares/)
    expect(tables.card_stages.find(r => r.tenant_id === 't1')).toMatchObject({ stage: 'supervised', offered_stage: null, changed_by: 'u1' })
    expect(recorded).toEqual([expect.objectContaining({ action: 'settings.edit', operation: 'card_stage.set', payload: { kind: 'book_trades', accept: true } })])
    expect((await (await GET()).json()).offers).toEqual([])
  })

  it('Not yet keeps the stage and holds the offer off', async () => {
    expect((await post({ kind: 'book_trades', accept: false })).status).toBe(200)
    expect(tables.card_stages.find(r => r.tenant_id === 't1')).toMatchObject({ stage: 'watch', offered_stage: null, declined_at: expect.any(String) })
  })

  it('refuses unknown kinds, no answer, no offer, no permission and no session', async () => {
    expect((await post({ kind: 'everything', accept: true })).status).toBe(400)
    expect((await post({ kind: 'book_trades' })).status).toBe(400)
    expect((await post({ kind: 'invoicing', accept: true })).status).toBe(400)
    denied = new Response('{}', { status: 403 })
    expect((await post({ kind: 'book_trades', accept: true })).status).toBe(403)
    me = null
    expect((await GET()).status).toBe(401)
    expect(recorded).toHaveLength(0)
  })
})
