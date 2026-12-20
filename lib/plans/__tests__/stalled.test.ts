import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { nudgeStalledJobs, stalledJobs, stalledText, DAILY_STALLED } from '../stalled'

// Jobs sitting on one of the office's own steps with nothing open on them go
// to the job planner each morning, so their next step comes up as a card.

const tables: Record<string, Row[]> = {}
const fake = fakeSupabase(tables)
const signals: { p_job: string; p_kind: string; p_text: string }[] = []
const db = { ...fake, rpc: vi.fn(async (_name: string, args: { p_job: string; p_kind: string; p_text: string }) => { signals.push(args); return { data: null, error: null } }) } as never
const AT = new Date('2026-12-20T00:00:00Z')
const daysAgo = (n: number) => new Date(AT.getTime() - n * 86_400_000).toISOString()

const job = (id: string, step: string, since: number, extra: Row = {}): Row => ({
  id, tenant_id: 't1', job_number: id.toUpperCase(), insurer: 'Castle Insurance', phase: 'in_repair', phase_step: step,
  phase_since: daysAgo(since), override_stage: null, plan_due_at: null, stall_nudged_at: null, ...extra,
})

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  signals.length = 0
  tables.jobs = [
    job('irc1', 'book_trades', 10), // stalled
    job('irc2', 'book_trades', 1), // not yet
    job('irc3', 'confirm_signature', 4, { phase: 'awaiting_signature' }), // stalled
    job('irc4', 'waiting_on_insurer', 60, { phase: 'awaiting_decision' }), // someone else's step
    job('irc5', 'book_trades', 10, { insurer: 'Midcity' }), // not IRC's
    job('irc6', 'book_trades', 10, { override_stage: 'on_hold' }),
    job('irc7', 'book_trades', 10), // has an open card
    job('irc8', 'book_trades', 10, { plan_due_at: new Date(AT.getTime() + 3_600_000).toISOString() }), // looked at soon anyway
    job('irc9', 'book_trades', 10, { stall_nudged_at: daysAgo(2) }), // handed over this week
    job('irc10', 'book_inspection', 2, { phase: 'awaiting_attendance' }), // stalled
  ]
  tables.action_queue = [{ id: 'c1', tenant_id: 't1', job_id: 'irc7', status: 'pending' }, { id: 'c2', tenant_id: 't1', job_id: 'irc1', status: 'done' }]
  tables.job_plan_signals = []
})

describe('stalled jobs', () => {
  it('finds jobs past their office step with nothing open on them, longest first', async () => {
    const out = await stalledJobs(db, 't1', AT)
    expect(out.map(j => [j.jobNumber, j.step, j.days])).toEqual([['IRC1', 'book_trades', 10], ['IRC3', 'confirm_signature', 4], ['IRC10', 'book_inspection', 2]])
  })

  it('leaves a job already waiting for the planner', async () => {
    tables.job_plan_signals = [{ job_id: 'irc1' }]
    expect((await stalledJobs(db, 't1', AT)).map(j => j.jobNumber)).toEqual(['IRC3', 'IRC10'])
  })

  it('hands them to the planner once a week, a few a morning', async () => {
    expect(await nudgeStalledJobs(db, 't1', AT)).toEqual(['IRC1', 'IRC3', 'IRC10'])
    expect(signals.map(s => [s.p_job, s.p_kind])).toEqual([['irc1', 'stalled'], ['irc3', 'stalled'], ['irc10', 'stalled']])
    expect(signals[0].p_text).toBe(stalledText({ id: 'irc1', jobNumber: 'IRC1', step: 'book_trades', days: 10 }))
    expect(signals[0].p_text).toContain('10 days on "Book the trades"')
    expect(tables.jobs.find(j => j.id === 'irc1')!.stall_nudged_at).toBe(AT.toISOString())
    // Not again the next morning
    expect(await nudgeStalledJobs(db, 't1', new Date(AT.getTime() + 86_400_000))).toEqual([])
  })

  it('caps the morning and keeps signals within what one holds', async () => {
    tables.jobs = Array.from({ length: 8 }, (_, i) => job(`old${i}`, 'invoice_insurer', 30 - i))
    tables.action_queue = []
    expect(await nudgeStalledJobs(db, 't1', AT)).toHaveLength(DAILY_STALLED)
    for (const s of signals) expect(s.p_text.length).toBeLessThanOrEqual(200)
  })
})
