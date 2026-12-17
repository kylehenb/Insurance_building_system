import { describe, it, expect } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { automationBoard, toGo, weekOf } from '../board'

// The automation board: the share of the work IRC did by itself, week by
// week, and how far each kind of decision is from running by itself.

const NOW = new Date('2026-12-17T04:00:00Z') // Thursday, Perth
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString()
const ev = (feature: string, kind: string | null, outcome: string, h: number, extra: Row = {}): Row =>
  ({ tenant_id: 't1', feature, kind, outcome, instruction: null, source_id: null, situation: {}, created_at: hoursAgo(h), ...extra })

describe('toGo', () => {
  it('says how many more untouched in a row a kind needs', () => {
    expect(toGo('low', Array(10).fill(true))).toBe(0)
    expect(toGo('low', Array(7).fill(true))).toBe(3)
    // One edit among the last 10 internal steps: it has to roll out of the window
    expect(toGo('low', [false, ...Array(9).fill(true)])).toBe(10)
    expect(toGo('medium', [false, ...Array(19).fill(true)])).toBe(0)
    expect(toGo('high', [])).toBe(40)
  })
})

describe('weekOf', () => {
  it('starts weeks on Monday in Perth', () => {
    expect(weekOf('2026-12-17T04:00:00Z')).toBe('2026-12-14')
    // Sunday 11pm UTC is Monday 7am in Perth
    expect(weekOf('2026-12-13T23:00:00Z')).toBe('2026-12-14')
  })
})

describe('automationBoard', () => {
  it('counts the week\'s work done by itself, less what was undone, and where each kind stands', async () => {
    const tables: Record<string, Row[]> = {
      learning_events: [
        ev('action_card', 'other', 'auto', 1),
        ev('action_card', 'other', 'auto', 2),
        ev('action_card', 'other', 'skipped', 3, { instruction: 'Undone — IRC did this by itself and it shouldn\'t have: wrong plumber', source_id: 'k1' }),
        ev('action_card', 'other', 'accepted', 4),
        ev('action_card', 'other', 'edited', 5),
        ev('promise', 'todo', 'accepted', 6),
        ev('promise', 'todo', 'skipped', 7),
        ev('action_card', 'other', 'accepted', 8, { situation: { insurer: 'Midcity' } }),
        ...Array.from({ length: 10 }, (_, i) => ev('action_step', 'add_job_note', 'accepted', 10 + i)),
        ...Array.from({ length: 5 }, (_, i) => ev('action_step', 'send_email:trade', 'accepted', 30 + i)),
      ],
      learning_auto_confirm: [{ tenant_id: 't1', feature: 'action_step', kind: 'send_email:insurer', enabled: false, off_reason: 'Undone on "Castle reply"' }],
      action_queue: [{ id: 'k1', tenant_id: 't1', title: 'Book the plumber' }],
      learning_reviews: [{ tenant_id: 't1', feature: 'action_card', summary: { held_back: [{ applies_when: 'Castle emails', lesson: 'cc the broker', conflicts: [{ why: 'sent without the broker' }] }] } }],
      learning_questions: [{ id: 'q1', tenant_id: 't1', status: 'open' }],
    }
    const board = await automationBoard(fakeSupabase(tables) as never, 't1', NOW)
    const week = board.weeks.at(-1)!
    // By itself: 2 cards + 2 to-dos; by a person: 2 card decisions; wrong: the undo and a skipped to-do (an undo reverses a run, it isn't a person's decision). Midcity left out
    expect(week).toMatchObject({ week: '2026-12-14', by_itself: 4, by_person: 2, wrong: 2, share: 33 })
    expect(board.weeks).toHaveLength(8)

    const kind = (k: string) => board.kinds.find(x => x.kind === k)!
    expect(kind('add_job_note')).toMatchObject({ status: 'ready', to_go: 0, risk: 'low', accepted: 10, needed: 10 })
    expect(kind('send_email:trade')).toMatchObject({ status: 'earning', to_go: 15, risk: 'medium' })
    expect(kind('send_email:insurer')).toMatchObject({ status: 'turned_off', off_reason: 'Undone on "Castle reply"', decided: 0 })
    expect(board.kinds[0].kind).toBe('add_job_note')

    expect(board.self_acting.find(s => s.feature === 'promise')).toMatchObject({ done: 2, right: 1, corrected: 1 })
    expect(board.undos).toEqual([{ card_id: 'k1', title: 'Book the plumber', at: hoursAgo(3), why: 'wrong plumber' }])
    expect(board.held_back).toEqual([{ feature: 'action_card', applies_when: 'Castle emails', lesson: 'cc the broker', why: 'sent without the broker' }])
    expect(board.open_questions).toBe(1)
  })
})
