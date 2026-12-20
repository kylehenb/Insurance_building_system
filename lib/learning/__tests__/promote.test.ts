import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Moving a kind of job up or down (§24.13): offers at the owner's bar, the
// owner's yes or not yet, dropping back when IRC slips, and the phone told.

const pushes: Row[] = []
vi.mock('@/lib/phone/push', () => ({ notifyPhoneUsers: vi.fn(async (_db: unknown, _t: string, _a: string, msg: Row) => { pushes.push(msg); return 1 }) }))
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))

const { reviewStages, decideStage, dropAlone, openOffers, stageReport } = await import('../promote')
const { stageOf } = await import('../stages')

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables) as never
const AT = new Date('2026-12-20T02:00:00Z')
const iso = (minsAgo: number) => new Date(AT.getTime() - minsAgo * 60_000).toISOString()
const graded = (type: string, stage: string, grade: string, minsAgo: number): Row => ({ tenant_id: 't1', situation_type: type, stage, grade, graded_at: iso(minsAgo) })

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  pushes.length = 0
  tables.card_stages = []
  tables.card_guesses = []
})

describe('offers', () => {
  it('asks to start trying once 2 of the last 3 guesses are right or close, once', async () => {
    tables.card_guesses = [graded('book_trades', 'watch', 'right', 1), graded('book_trades', 'watch', 'wrong', 2), graded('book_trades', 'watch', 'close', 3), graded('insured_update', 'watch', 'right', 1)]
    const out = await reviewStages(db, 't1', AT)
    expect(out.map(c => [c.type, c.what, c.to])).toEqual([['book_trades', 'offered', 'supervised']])
    expect(out[0].text).toContain('right or close 2 of the last 3 times')
    expect(pushes[0]).toMatchObject({ title: 'IRC wants to start trying', url: '/m/actions', tag: 'stage-book_trades' })
    expect((await openOffers(db, 't1')).map(o => [o.situation_type, o.offered_stage])).toEqual([['book_trades', 'supervised']])
    // Not asked twice
    expect(await reviewStages(db, 't1', AT)).toEqual([])
    // Still watching until the owner says yes
    expect(await stageOf(db, 't1', 'book_trades')).toBe('watch')
  })

  it('doesn\'t ask again within a week of "not yet"', async () => {
    tables.card_guesses = [graded('book_trades', 'watch', 'right', 1), graded('book_trades', 'watch', 'right', 2), graded('book_trades', 'watch', 'right', 3)]
    await reviewStages(db, 't1', AT)
    const no = await decideStage(db, 't1', 'u1', 'book_trades', { accept: false }, AT)
    expect(no.text).toContain('won\'t ask again for a week')
    expect(await reviewStages(db, 't1', new Date(AT.getTime() + 86_400_000))).toEqual([])
    expect((await reviewStages(db, 't1', new Date(AT.getTime() + 8 * 86_400_000))).map(c => c.type)).toEqual(['book_trades'])
  })
})

describe('the owner\'s word', () => {
  it('moves a kind up on yes, and can set any stage outright', async () => {
    tables.card_guesses = [graded('book_trades', 'watch', 'right', 1), graded('book_trades', 'watch', 'right', 2), graded('book_trades', 'watch', 'close', 3)]
    await reviewStages(db, 't1', AT)
    const yes = await decideStage(db, 't1', 'u1', 'book_trades', { accept: true }, AT)
    expect(yes).toMatchObject({ type: 'book_trades', stage: 'supervised' })
    expect(yes.text).toContain('prepares "booking the trades" jobs for you to check')
    expect(tables.card_stages[0]).toMatchObject({ stage: 'supervised', changed_by: 'u1', offered_at: null })
    expect((await decideStage(db, 't1', 'u1', 'insurer_request', { stage: 'alone' }, AT)).stage).toBe('alone')
    await expect(decideStage(db, 't1', 'u1', 'complaint', { accept: true }, AT)).rejects.toThrow('hasn\'t asked')
    await expect(decideStage(db, 't1', 'u1', 'nonsense', { stage: 'watch' }, AT)).rejects.toThrow('Unknown kind')
  })
})

describe('dropping back', () => {
  it('goes back to watching when supervised cards slip, counting only since it was promoted', async () => {
    tables.card_stages = [{ tenant_id: 't1', situation_type: 'book_trades', stage: 'supervised', changed_at: iso(60), offered_at: null, offered_stage: null, declined_at: null }]
    // Old wrongs from before the promotion don't count
    tables.card_guesses = [graded('book_trades', 'supervised', 'wrong', 90), graded('book_trades', 'supervised', 'wrong', 80), graded('book_trades', 'supervised', 'wrong', 70), graded('book_trades', 'supervised', 'right', 10)]
    expect(await reviewStages(db, 't1', AT)).toEqual([])
    tables.card_guesses.push(graded('book_trades', 'supervised', 'wrong', 5), graded('book_trades', 'supervised', 'wrong', 1))
    const out = await reviewStages(db, 't1', AT)
    expect(out.map(c => [c.what, c.to])).toEqual([['dropped', 'watch']])
    expect(await stageOf(db, 't1', 'book_trades')).toBe('watch')
    expect(pushes[0].title).toBe('IRC is watching again')
  })

  it('offers to go alone after a long untouched run, and drops back to checking on an undo', async () => {
    tables.card_stages = [{ tenant_id: 't1', situation_type: 'book_trades', stage: 'supervised', changed_at: iso(10_000), offered_at: null, offered_stage: null, declined_at: null }]
    tables.card_guesses = Array.from({ length: 20 }, (_, i) => graded('book_trades', 'supervised', 'right', i + 1))
    const out = await reviewStages(db, 't1', AT)
    expect(out.map(c => [c.what, c.to])).toEqual([['offered', 'alone']])
    expect(out[0].text).toContain('20 of the last 20')
    await decideStage(db, 't1', 'u1', 'book_trades', { accept: true }, AT)
    expect(await stageOf(db, 't1', 'book_trades')).toBe('alone')
    expect(await dropAlone(db, 't1', 'book_trades', 'u1', 'Undone on "Book Dave"')).toBe(true)
    expect(await stageOf(db, 't1', 'book_trades')).toBe('supervised')
    expect(await dropAlone(db, 't1', 'book_trades', 'u1', 'again')).toBe(false)
  })
})

describe('the report', () => {
  it('says each kind\'s stage and record', async () => {
    tables.card_guesses = [graded('book_trades', 'watch', 'right', 1), graded('book_trades', 'watch', 'wrong', 2)]
    const rows = await stageReport(db, 't1')
    expect(rows.find(r => r.type === 'book_trades')).toMatchObject({ stage: 'watch', watched: 'guess right or close 1 of the last 2' })
    expect(rows.find(r => r.type === 'complaint')!.watched).toBe('no guesses graded yet')
  })
})
