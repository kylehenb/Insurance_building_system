import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { runLapses } from '../lapse'

// The safety net for insurers who never decide: no warning beforehand, just
// "no decision" once the insurer's lapse time has passed, paid or not (unpaid
// ones wait in Finished); with something not yet invoiced, a check to invoice it.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables) as never
const AT = new Date('2026-11-02T00:00:00Z')
const daysAgo = (n: number) => new Date(AT.getTime() - n * 86_400_000).toISOString()

afterEach(() => { vi.useRealTimers() })

beforeEach(() => {
  // Checks must be in the future: run as if it's AT
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(AT)
  for (const k of Object.keys(tables)) delete tables[k]
  tables.users = [{ id: 'admin1', tenant_id: 't1', role: 'admin' }]
  tables.clients = [{ id: 'castle', decision_lapse_days: 180 }, { id: 'never', decision_lapse_days: 0 }, { id: 'quick', decision_lapse_days: 30 }]
  const job = (id: string, client: string, since: string): Row => ({ id, tenant_id: 't1', job_number: id.toUpperCase(), insurer: 'Castle Insurance', client_id: client, phase: 'awaiting_decision', phase_since: since, lapsed_at: null, closed_by_hand: null, override_stage: null, assigned_to: null })
  tables.jobs = [
    job('irc1', 'castle', daysAgo(200)), // lapsed, all paid → closes
    job('irc2', 'castle', daysAgo(190)), // lapsed, invoice not sent → check
    job('irc3', 'castle', daysAgo(170)), // two weeks out → nothing (no warning)
    job('irc4', 'castle', daysAgo(30)), // fine
    job('irc5', 'never', daysAgo(900)), // never lapses
    job('irc6', 'quick', daysAgo(40)), // past its insurer's 30 days, nothing invoiced → check
    job('irc7', 'castle', daysAgo(195)), // lapsed, invoice sent but showing unpaid → lapses too (it waits in Finished)
  ]
  tables.invoices = [
    { job_id: 'irc1', direction: 'outbound', invoice_type: 'assessment', status: 'paid' },
    { job_id: 'irc2', direction: 'outbound', invoice_type: 'assessment', status: 'draft' },
    { job_id: 'irc7', direction: 'outbound', invoice_type: 'assessment', status: 'sent' },
  ]
})

describe('the lapse safety net', () => {
  it('lapses the invoiced, flags what is still to invoice, and leaves the rest — with no warning before', async () => {
    const out = await runLapses(db, AT)
    expect(out).toEqual({ lapsed: ['IRC1', 'IRC7'], blocked: ['IRC2', 'IRC6'] })
    expect(tables.jobs.find(j => j.id === 'irc1')!.lapsed_at).toBe(AT.toISOString())
    const note = (c: Row) => (c.follow_up as { note: string }).note
    expect(tables.action_queue.map(c => [c.job_id, c.rule_key])).toEqual([['irc2', 'lapse_blocked'], ['irc6', 'lapse_blocked']])
    expect(note(tables.action_queue[0])).toMatch(/^Castle Insurance hasn't decided on IRC2 in over 6 months\. It can close as "no decision" once everything on it is invoiced/)
    expect(note(tables.action_queue[1])).toMatch(/in over 30 days\./)
    expect((tables.action_queue[0].follow_up as { note: string }).note).toContain('1 invoice hasn\'t been sent')
    expect((tables.action_queue[1].follow_up as { note: string }).note).toContain('nothing has been invoiced on it yet')
    // Once each per wait (the lapsed ones move on when their phase is worked out)
    tables.jobs = tables.jobs.filter(j => !j.lapsed_at)
    expect(await runLapses(db, AT)).toEqual({ lapsed: [], blocked: [] })
  })

  it('raises at most three new checks a day, the longest waits first', async () => {
    tables.jobs = Array.from({ length: 5 }, (_, i) => ({ id: `old${i}`, tenant_id: 't1', job_number: `OLD${i}`, insurer: 'Castle Insurance', client_id: 'castle', phase: 'awaiting_decision', phase_since: daysAgo(400 - i), lapsed_at: null, closed_by_hand: null, override_stage: null }))
    expect((await runLapses(db, AT)).blocked).toEqual(['OLD0', 'OLD1', 'OLD2'])
  })
})
