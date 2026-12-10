import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Settings → Office manual's API: reading needs manual.view; "write it now"
// needs settings.edit and is logged; "Tell IRC" goes through the debrief like
// anything the owner tells IRC. Nobody edits a page by hand.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)
const blocked = new Set<string>()
const recorded: Row[] = []
const debrief = vi.fn(async () => [{ id: 'l1', lesson: 'Send for signature the same day', applies_when: 'Approved quotes', shared: true, tone: 'neutral' }])
const writeManual = vi.fn(async () => ({ tenantId: 't1', mode: 'seed', changed: ['standards', 'stages/5-signature'] }))

vi.mock('@/lib/auth/session', () => ({ sessionUser: async () => ({ tenantId: 't1', userId: 'u1' }), unauthorized: () => new Response('{}', { status: 401 }) }))
vi.mock('@/lib/permissions/http', () => ({
  permissionDenied: async (_t: string, _u: string, action: string) => (blocked.has(action) ? new Response(JSON.stringify({ error: 'Not allowed' }), { status: 403 }) : null),
}))
vi.mock('@/lib/permissions/resolve', () => ({ permissionLevel: async (_t: string, _u: string, action: string) => (blocked.has(action) ? 'blocked' : 'allowed') }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => db }))
vi.mock('@/lib/activity/log', () => ({ recordActivity: async (p: Row) => { recorded.push(p) } }))
vi.mock('@/lib/learning/debrief', () => ({ debrief, MAX_SAID: 12000, OFFICE: 'office' }))
vi.mock('@/lib/manual/writer', () => ({ writeManual }))

const { GET, POST } = await import('../route')
const { savePage } = await import('@/lib/manual/pages')
const get = (q = '') => GET(Object.assign(new Request(`https://app.test/api/manual${q}`), { nextUrl: new URL(`https://app.test/api/manual${q}`) }) as never)
const post = (body: Row) => POST(new Request('https://app.test/api/manual', { method: 'POST', body: JSON.stringify(body) }) as never)

beforeEach(async () => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.manual_pages = []
  tables.manual_page_versions = []
  tables.learning_lessons = []
  tables.learning_reviews = []
  blocked.clear()
  recorded.length = 0
  debrief.mockClear()
  writeManual.mockClear()
  vi.stubEnv('ANTHROPIC_API_KEY', 'test')
  await savePage(db as never, 't1', { path: 'stages/5-signature', title: 'Signature', body: 'Send it the same day.', updatedBy: 'seed', reason: 'First draft' })
})

describe('GET /api/manual', () => {
  it('needs "Read the office manual"', async () => {
    blocked.add('manual.view')
    expect((await get()).status).toBe(403)
  })

  it('lists the pages, and a page in full with its history', async () => {
    const list = await (await get()).json()
    expect(list.pages).toEqual([expect.objectContaining({ path: 'stages/5-signature', title: 'Signature', version: 1 })])
    expect(list.page).toBeNull()
    expect(list).toMatchObject({ canWrite: true, canTell: true })
    const one = await (await get('?path=stages/5-signature')).json()
    expect(one.page.body).toBe('Send it the same day.')
    expect(one.history[0]).toMatchObject({ version: 1, reason: 'First draft' })
    expect((await get('?path=standards')).status).toBe(404)
  })
})

describe('POST /api/manual', () => {
  it('writes it now with settings.edit, and logs it', async () => {
    blocked.add('settings.edit')
    expect((await post({ action: 'write' })).status).toBe(403)
    blocked.clear()
    const res = await post({ action: 'write' })
    expect(res.status).toBe(200)
    expect(writeManual).toHaveBeenCalledWith(db, { tenantId: 't1' })
    expect(recorded[0]).toMatchObject({ action: 'settings.edit', event: 'manual.write', summary: 'Had IRC write the office manual (2 pages)' })
  })

  it('takes "Tell IRC" through the debrief, with the page it was about', async () => {
    const res = await post({ action: 'tell', path: 'stages/5-signature', said: 'Same day, and check the excess first' })
    expect((await res.json()).takeaways).toHaveLength(1)
    expect(debrief).toHaveBeenCalledWith(db, expect.objectContaining({
      tenantId: 't1', userId: 'u1', feature: 'office', said: 'Same day, and check the excess first',
      situation: { kind: 'manual', page: 'stages/5-signature' },
    }))
    expect((await post({ action: 'tell', said: '  ' })).status).toBe(400)
    expect((await post({ action: 'tell', path: 'nope/x y', said: 'x' })).status).toBe(404)
  })

  it('"Tell IRC" needs both reading the manual and reviewing action cards', async () => {
    blocked.add('actions.review')
    expect((await post({ action: 'tell', said: 'x' })).status).toBe(403)
    expect(debrief).not.toHaveBeenCalled()
  })
})
