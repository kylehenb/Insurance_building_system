import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Job plans' switch (tech spec §26): the session's tenant, permission settings.edit, logged.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)
let denied: Response | null = null
const recorded: unknown[] = []

vi.mock('@/lib/auth/session', () => ({ sessionUser: async () => ({ tenantId: 't1', userId: 'u1' }), unauthorized: () => new Response('{}', { status: 401 }) }))
vi.mock('@/lib/permissions/http', () => ({ permissionDenied: async () => denied }))
vi.mock('@/lib/permissions/resolve', () => ({ permissionLevel: async () => 'allowed' }))
vi.mock('@/lib/activity/log', () => ({ recordOperation: async (p: unknown) => { recorded.push(p) } }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => db, createClient: async () => db }))
vi.mock('@/lib/mail/sync', () => ({ mailDb: () => db, getMailbox: async () => ({ id: 'mb1' }) }))
vi.mock('@/lib/mcp/tools', () => ({ MCP_TOOLS: [] }))

const { GET, POST } = await import('../route')
const post = (body: unknown) => POST(new Request('https://app.test/api/plans/settings', { method: 'POST', body: JSON.stringify(body) }) as never)

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  denied = null
  recorded.length = 0
})

describe('/api/plans/settings', () => {
  it('is off with the defaults until turned on', async () => {
    expect(await (await GET()).json()).toEqual({ enabled: false, dailyLimit: 200, insurerSlipDays: 7, canChange: true })
  })

  it('turns plans on and sets the numbers, logged', async () => {
    expect((await post({ enabled: true, insurerSlipDays: 5 })).status).toBe(200)
    expect(await (await GET()).json()).toMatchObject({ enabled: true, insurerSlipDays: 5 })
    expect(tables.automation_config.every(r => r.tenant_id === 't1')).toBe(true)
    expect(recorded).toEqual([expect.objectContaining({ action: 'settings.edit', operation: 'job_plans.set', payload: { enabled: true, insurerSlipDays: 5 } })])
  })

  it('refuses bad input, and anyone without settings.edit', async () => {
    expect((await post({ dailyLimit: -1 })).status).toBe(400)
    expect((await post({})).status).toBe(400)
    denied = new Response('{}', { status: 403 })
    expect((await post({ enabled: true })).status).toBe(403)
    expect(tables.automation_config ?? []).toEqual([])
  })
})
