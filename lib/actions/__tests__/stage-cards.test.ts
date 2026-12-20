import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// A job's card by its type's stage (§24.13): supervised → the phone is told
// it's ready to check; alone → it runs as the owner who let it (one in ten
// held back for them); watch → nothing.

const pushes: Row[] = []
vi.mock('@/lib/phone/push', () => ({ notifyPhoneUsers: vi.fn(async (_db: unknown, _t: string, _a: string, msg: Row) => { pushes.push(msg); return 1 }) }))
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))
const level = vi.fn(async () => 'allowed')
vi.mock('@/lib/permissions/resolve', () => ({ permissionLevel: (...a: unknown[]) => (level as (...x: unknown[]) => unknown)(...a) }))
const confirmCard = vi.fn(async (_t: string, _u: string, id: string) => ({ ...tables.action_queue.find(c => c.id === id), status: 'done', outcome: 'Auto-confirmed: 1 step done' }))
vi.mock('../confirm', () => ({ confirmCard: (...a: unknown[]) => (confirmCard as (...x: unknown[]) => unknown)(...a) }))
const recordAutoRun = vi.fn(async () => {})
vi.mock('../undo-auto', () => ({ recordAutoRun: (...a: unknown[]) => (recordAutoRun as (...x: unknown[]) => unknown)(...a) }))
const isSpotCheck = vi.fn(() => false)
vi.mock('../auto-confirm', () => ({ isSpotCheck: (...a: unknown[]) => (isSpotCheck as (...x: unknown[]) => unknown)(...a) }))

const { afterJobCard } = await import('../stage-cards')

const tables: Record<string, Row[]> = {}
const fake = fakeSupabase(tables)
const signals: Row[] = []
const db = { ...fake, rpc: vi.fn(async (_n: string, args: Row) => { signals.push(args); return { data: null, error: null } }) } as never

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  pushes.length = 0
  signals.length = 0
  confirmCard.mockClear()
  recordAutoRun.mockClear()
  isSpotCheck.mockReturnValue(false)
  level.mockResolvedValue('allowed')
  tables.jobs = [{ id: 'j1', job_number: 'IRC1076' }]
  tables.action_queue = [{
    id: 'c1', tenant_id: 't1', job_id: 'j1', source: 'plan', status: 'pending', starred_by: null, title: 'Book the plumber for Tue',
    situation: { type: 'book_trades' }, steps: [{ id: 's1', tool: 'book_trade_visit', summary: 'Book Dave Plumbing Tue 7am', args: {} }],
  }]
  tables.card_stages = []
})

describe('a job card after the planner wrote it', () => {
  it('does nothing while its type is watched, or with no new steps', async () => {
    expect(await afterJobCard(db, 't1', 'j1', { newSteps: 1 })).toBe('none')
    tables.card_stages = [{ tenant_id: 't1', situation_type: 'book_trades', stage: 'supervised' }]
    expect(await afterJobCard(db, 't1', 'j1', { newSteps: 0 })).toBe('none')
    expect(pushes).toEqual([])
  })

  it('tells the phone a supervised card is ready to check', async () => {
    tables.card_stages = [{ tenant_id: 't1', situation_type: 'book_trades', stage: 'supervised' }]
    expect(await afterJobCard(db, 't1', 'j1', { newSteps: 1 })).toBe('notified')
    expect(pushes[0]).toMatchObject({ title: 'Ready to check: IRC1076', body: 'Book the plumber for Tue — Book Dave Plumbing Tue 7am', url: '/m/actions', tag: 'card-j1' })
    expect(confirmCard).not.toHaveBeenCalled()
  })

  it('runs an alone card as the owner who let it, and says so', async () => {
    tables.card_stages = [{ tenant_id: 't1', situation_type: 'book_trades', stage: 'alone', changed_by: 'owner1' }]
    expect(await afterJobCard(db, 't1', 'j1', { newSteps: 1 })).toBe('ran')
    expect(confirmCard).toHaveBeenCalledWith('t1', 'owner1', 'c1', [{ id: 's1' }], expect.objectContaining({ auto: true }))
    expect(recordAutoRun).toHaveBeenCalledWith(db, expect.objectContaining({ id: 'c1' }), [{ feature: 'card_stage', kind: 'book_trades' }], 'owner1')
    expect(signals[0]).toMatchObject({ p_job: 'j1', p_kind: 'done' })
    expect(pushes[0].title).toBe('Done by IRC: IRC1076')
  })

  it('holds an alone card back for the owner on a spot check, a redo at their word, or when the owner can\'t confirm cards any more', async () => {
    tables.card_stages = [{ tenant_id: 't1', situation_type: 'book_trades', stage: 'alone', changed_by: 'owner1' }]
    isSpotCheck.mockReturnValue(true)
    expect(await afterJobCard(db, 't1', 'j1', { newSteps: 1 })).toBe('notified')
    isSpotCheck.mockReturnValue(false)
    expect(await afterJobCard(db, 't1', 'j1', { newSteps: 1, told: true })).toBe('notified')
    level.mockResolvedValue('approval')
    expect(await afterJobCard(db, 't1', 'j1', { newSteps: 1 })).toBe('notified')
    expect(confirmCard).not.toHaveBeenCalled()
  })
})
