import { describe, it, expect, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { autoConfirmFor, dismissAutoConfirm, pendingAutoConfirm, readiness, refreshAutoConfirmSuggestions, setAutoConfirm, switchOff } from '../auto-confirm'
import { clearsBar, riskOf, wilsonLower } from '../autonomy'

// Auto-confirm is off until someone turns it on; the office is asked once a
// kind has cleared the bar for its risk: 10 untouched in a row for a step that
// stays in the office, 19 of the last 20 for one to a trade, 39 of the last 40
// for insurers, homeowners, money and whole cards.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)
const NOW = new Date('2026-10-29T00:00:00Z')

/** n decisions on a kind, newest first; `edited` of them changed */
function decisions(n: number, kind = 'invoice', edited = 0, feature = 'action_card') {
  for (let i = 0; i < n; i++) {
    tables.learning_events.push({ tenant_id: 't1', feature, kind, outcome: i < edited ? 'edited' : 'accepted', created_at: new Date(NOW.getTime() - (i + 1) * 3_600_000).toISOString() })
  }
}
const steps = (n: number, kind: string, edited = 0) => decisions(n, kind, edited, 'action_step')

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.learning_events = []
})

describe('the bar', () => {
  it('rises with risk', () => {
    expect(riskOf('action_step', 'add_job_note')).toBe('low')
    expect(riskOf('action_step', 'send_email:trade')).toBe('medium')
    expect(riskOf('action_step', 'send_email:insurer')).toBe('high')
    expect(riskOf('action_step', 'send_email:insured')).toBe('high')
    expect(riskOf('action_step', 'create_invoice')).toBe('high')
    expect(riskOf('action_step', 'something_new')).toBe('high')
    expect(riskOf('action_card', 'other')).toBe('high')
  })

  it('reads the lowest likely accuracy, so a short lucky run can\'t pass a high bar', () => {
    expect(wilsonLower(10, 10)).toBeGreaterThan(0.7)
    expect(wilsonLower(9, 10)).toBeLessThan(0.7)
    expect(clearsBar('medium', 19, 20)).toBe(true)
    expect(clearsBar('medium', 18, 20)).toBe(false)
    expect(clearsBar('high', 20, 20)).toBe(false)
    expect(clearsBar('high', 39, 40)).toBe(true)
    expect(clearsBar('high', 38, 40)).toBe(false)
  })
})

describe('readiness', () => {
  it('a step that stays in the office: 10 untouched in a row — instructions don\'t count', async () => {
    steps(10, 'add_job_note')
    tables.learning_events.push({ tenant_id: 't1', feature: 'action_step', kind: 'add_job_note', outcome: 'instructed', created_at: NOW.toISOString() })
    expect(await readiness(db as never, 't1', 'action_step', 'add_job_note')).toEqual({ decided: 10, accepted: 10, pct: 100, ready: true, risk: 'low', needed: 10 })
    steps(10, 'add_todo', 1)
    expect((await readiness(db as never, 't1', 'action_step', 'add_todo')).ready).toBe(false)
  })

  it('an email to a trade: 19 of the last 20, not 18, and not with fewer than 20', async () => {
    steps(25, 'send_email:trade', 1)
    expect(await readiness(db as never, 't1', 'action_step', 'send_email:trade')).toMatchObject({ decided: 20, accepted: 19, pct: 95, ready: true, risk: 'medium' })
    steps(25, 'reply_to_email:trade', 2)
    expect((await readiness(db as never, 't1', 'action_step', 'reply_to_email:trade')).ready).toBe(false)
    steps(19, 'book_trade_visit')
    expect((await readiness(db as never, 't1', 'action_step', 'book_trade_visit')).ready).toBe(false)
  })

  it('insurers, homeowners and whole cards: 39 of the last 40 — and runs IRC did by itself don\'t count', async () => {
    decisions(20)
    expect((await readiness(db as never, 't1', 'action_card', 'invoice')).ready).toBe(false)
    decisions(40)
    for (let i = 0; i < 5; i++) tables.learning_events.push({ tenant_id: 't1', feature: 'action_card', kind: 'invoice', outcome: 'auto', created_at: NOW.toISOString() })
    expect(await readiness(db as never, 't1', 'action_card', 'invoice')).toMatchObject({ decided: 40, accepted: 40, ready: true, risk: 'high', needed: 40 })
  })
})

describe('asking the office', () => {
  it('asks once a kind is ready, and only once while the question is open', async () => {
    decisions(40)
    expect(await refreshAutoConfirmSuggestions(db as never, 't1', 'action_card', ['invoice', 'other'], NOW)).toEqual(['invoice'])
    expect(await refreshAutoConfirmSuggestions(db as never, 't1', 'action_card', ['invoice', 'other'], NOW)).toEqual([])
    const pending = await pendingAutoConfirm(db as never, 't1')
    expect(pending).toEqual([{ feature: 'action_card', kind: 'invoice', readiness: { decided: 40, accepted: 40, pct: 100, ready: true, risk: 'high', needed: 40 } }])
    // Asking doesn't turn it on
    expect(await autoConfirmFor(db as never, 't1', 'action_card', 'invoice')).toBeNull()
  })

  it('never offers a switch for a feature that has none — and takes back an old offer', async () => {
    for (let i = 0; i < 40; i++) tables.learning_events.push({ tenant_id: 't1', feature: 'promise', kind: 'todo', outcome: 'accepted', created_at: new Date(NOW.getTime() - i * 1000).toISOString() })
    tables.learning_auto_confirm = [{ tenant_id: 't1', feature: 'promise', kind: 'todo', enabled: false, changed_by: null, changed_at: null, suggested_at: NOW.toISOString(), dismissed_at: null }]
    expect(await pendingAutoConfirm(db as never, 't1')).toEqual([])
    expect(await refreshAutoConfirmSuggestions(db as never, 't1', 'promise', ['todo'], NOW)).toEqual([])
    expect(tables.learning_auto_confirm[0].suggested_at).toBeNull()
  })

  it('"Not now" stops asking for 30 days', async () => {
    steps(20, 'send_email:trade')
    await refreshAutoConfirmSuggestions(db as never, 't1', 'action_step', ['send_email:trade'], NOW)
    await dismissAutoConfirm(db as never, 't1', 'action_step', 'send_email:trade', new Date(NOW.getTime() + 1000))
    expect(await pendingAutoConfirm(db as never, 't1')).toEqual([])
    const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000)
    expect(await refreshAutoConfirmSuggestions(db as never, 't1', 'action_step', ['send_email:trade'], later(10))).toEqual([])
    expect(await refreshAutoConfirmSuggestions(db as never, 't1', 'action_step', ['send_email:trade'], later(31))).toEqual(['send_email:trade'])
  })

  it('stops asking when a kind is no longer good enough, and never asks about one that\'s on', async () => {
    steps(20, 'send_email:trade')
    await refreshAutoConfirmSuggestions(db as never, 't1', 'action_step', ['send_email:trade'], NOW)
    // One change in the last 20 is still good enough; a second isn't
    tables.learning_events.push({ tenant_id: 't1', feature: 'action_step', kind: 'send_email:trade', outcome: 'edited', created_at: NOW.toISOString() })
    await refreshAutoConfirmSuggestions(db as never, 't1', 'action_step', ['send_email:trade'], NOW)
    expect(await pendingAutoConfirm(db as never, 't1')).toHaveLength(1)
    tables.learning_events.push({ tenant_id: 't1', feature: 'action_step', kind: 'send_email:trade', outcome: 'edited', created_at: new Date(NOW.getTime() + 1000).toISOString() })
    await refreshAutoConfirmSuggestions(db as never, 't1', 'action_step', ['send_email:trade'], NOW)
    expect(await pendingAutoConfirm(db as never, 't1')).toEqual([])
    steps(10, 'add_job_note')
    await setAutoConfirm(db as never, 't1', 'action_step', 'add_job_note', true, 'u1')
    expect(await refreshAutoConfirmSuggestions(db as never, 't1', 'action_step', ['add_job_note'], NOW)).toEqual([])
  })
})

describe('switching itself off', () => {
  it('turns off a switch that was on, says why, and does nothing to one that was off', async () => {
    await setAutoConfirm(db as never, 't1', 'action_step', 'send_email:trade', true, 'u1')
    expect(await switchOff(db as never, 't1', 'action_step', 'send_email:trade', 'u2', 'Undone on "Book the painter"')).toBe(true)
    expect(await autoConfirmFor(db as never, 't1', 'action_step', 'send_email:trade')).toBeNull()
    expect(tables.learning_auto_confirm[0]).toMatchObject({ enabled: false, off_reason: 'Undone on "Book the painter"', changed_by: 'u2' })
    expect(await switchOff(db as never, 't1', 'action_step', 'send_email:trade', 'u2', 'again')).toBe(false)
    // Turning it back on clears the reason
    await setAutoConfirm(db as never, 't1', 'action_step', 'send_email:trade', true, 'u1')
    expect(tables.learning_auto_confirm[0].off_reason).toBeNull()
  })
})

describe('the switch', () => {
  it('runs as whoever turned it on, until it\'s turned off', async () => {
    await setAutoConfirm(db as never, 't1', 'action_card', 'invoice', true, 'u1')
    expect(await autoConfirmFor(db as never, 't1', 'action_card', 'invoice')).toEqual({ userId: 'u1' })
    expect(await autoConfirmFor(db as never, 't2', 'action_card', 'invoice')).toBeNull()
    await setAutoConfirm(db as never, 't1', 'action_card', 'invoice', false, 'u2')
    expect(await autoConfirmFor(db as never, 't1', 'action_card', 'invoice')).toBeNull()
    expect(tables.learning_auto_confirm).toHaveLength(1)
  })
})
