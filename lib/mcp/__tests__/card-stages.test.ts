import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'

// What IRC is learning, by voice (§24.13, §10b): each kind's stage and record,
// offers to answer, and the owner's word on moving a kind up or down.

vi.mock('@/lib/phone/push', () => ({ notifyPhoneUsers: vi.fn(async () => 1) }))
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))
const { listCardStages, decideCardStage, offersText } = await import('../tools/card-stages')

const tables: Record<string, Row[]> = {}
const ctx = { supabase: fakeSupabase(tables) as never, tenantId: 't1', userId: 'u1' }

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.card_stages = [{ tenant_id: 't1', situation_type: 'book_trades', stage: 'watch', offered_at: '2026-12-20T00:00:00Z', offered_stage: 'supervised', declined_at: null, note: 'IRC thinks it can start preparing "booking the trades" jobs. Start trying?' }]
  tables.card_guesses = [{ tenant_id: 't1', situation_type: 'book_trades', stage: 'watch', grade: 'right', graded_at: '2026-12-19T00:00:00Z' }]
})

describe('card stage tools', () => {
  it('lists offers, what\'s being tried and what\'s being watched', async () => {
    const out = await listCardStages.run({}, ctx as never)
    expect(out.text).toContain('Waiting for your yes:\n- IRC thinks it can start preparing "booking the trades" jobs. Start trying?')
    expect(out.text).toContain('Nothing is being tried or done on its own yet.')
    expect(out.text).toContain('- Booking the trades: guess right or close 1 of the last 1')
  })

  it('answers an offer, and sets a stage outright', async () => {
    const yes = await decideCardStage.run({ kind: 'book_trades', accept: true }, ctx as never)
    expect(yes.text).toContain('IRC now prepares "booking the trades" jobs for you to check')
    expect(tables.card_stages[0].stage).toBe('supervised')
    const stop = await decideCardStage.run({ kind: 'book_trades', stage: 'watch' }, ctx as never)
    expect(stop.text).toContain('watching "booking the trades" jobs again')
    expect((await decideCardStage.run({ kind: 'book_trades' }, ctx as never)).isError).toBe(true)
    expect((await decideCardStage.run({ kind: 'complaint', accept: true }, ctx as never)).isError).toBe(true)
    expect(decideCardStage.permission).toBe('settings.edit')
  })

  it('puts open offers in the briefing', async () => {
    expect(await offersText(ctx)).toContain('IRC is asking (answer with decide_card_stage):\n- IRC thinks it can start preparing')
    tables.card_stages = []
    expect(await offersText(ctx)).toBe('')
  })
})
