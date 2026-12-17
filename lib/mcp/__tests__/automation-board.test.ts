import { describe, it, expect } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'
import { describeBoard, getAutomationBoard } from '@/lib/mcp/tools/automation-board'
import { MCP_TOOLS } from '@/lib/mcp/tools'
import type { AutomationBoard } from '@/lib/learning/board'

// The automation board by voice (tech spec §24.12, §10b): the same automationBoard as the page

const week = (share: number | null, extra = {}) => ({ week: '2026-12-14', by_itself: 0, by_person: 0, wrong: 0, share, ...extra })

describe('get_automation_board', () => {
  it('is registered, read-only, with no permission (like the page)', () => {
    const tool = MCP_TOOLS.find(t => t.name === 'get_automation_board')!
    expect(tool).toBeDefined()
    expect(tool.permission).toBeUndefined()
    expect(tool.annotations?.readOnlyHint).toBe(true)
  })

  it('says the share, what runs, what is ready, what is closest and what went wrong', () => {
    const board: AutomationBoard = {
      weeks: [week(10), week(10), week(10), week(20), week(20), week(20), week(20), week(35, { by_itself: 7, by_person: 12, wrong: 1 })],
      kinds: [
        { feature: 'action_step', kind: 'add_job_note', risk: 'low', needed: 10, decided: 10, accepted: 10, to_go: null, status: 'running', off_reason: null },
        { feature: 'action_step', kind: 'set_follow_up', risk: 'low', needed: 10, decided: 10, accepted: 10, to_go: 0, status: 'ready', off_reason: null },
        { feature: 'action_step', kind: 'send_email:trade', risk: 'medium', needed: 20, decided: 15, accepted: 15, to_go: 5, status: 'earning', off_reason: null },
        { feature: 'action_step', kind: 'send_email:insurer', risk: 'high', needed: 40, decided: 3, accepted: 2, to_go: 40, status: 'turned_off', off_reason: 'Undone on "Castle reply"' },
      ],
      self_acting: [{ feature: 'promise', label: 'To-dos from what the office promised', done: 10, right: 9, corrected: 1 }],
      undos: [{ card_id: 'k1', title: 'Book the plumber', at: '2026-12-15T00:00:00Z', why: 'wrong plumber' }],
      held_back: [], open_questions: 2,
      settled: [{ id: 'l1', feature: 'action_card', applies_when: 'a trade quotes', lesson: 'Forward trade quotes to the insurer the same day', support_count: 9, created_at: '2026-11-01T00:00:00Z', suggestion: { id: 'h1', status: 'open' } }],
    }
    const text = describeBoard(board, { add_job_note: 'Job notes', set_follow_up: 'Follow-up dates', 'send_email:trade': 'Emails to trades', 'send_email:insurer': 'Emails to insurers' })
    expect(text).toContain('This week IRC did 35% of the work by itself and right: 7 done by itself, 12 decided by you, 1 undone or corrected — up 15 points on four weeks ago.')
    expect(text).toContain('Running by itself: Job notes.')
    expect(text).toContain('Ready to turn on, on the Learning page: Follow-up dates.')
    expect(text).toContain('Closest to ready: Emails to trades (5 more untouched in a row).')
    expect(text).toContain('Turned off after an undo: Emails to insurers — Undone on "Castle reply".')
    expect(text).toContain('to-dos from what the office promised, 9 of 10 left as IRC did them')
    expect(text).toContain('1 undone in the last 30 days: Book the plumber (wrong plumber).')
    expect(text).toContain('1 lesson has settled and can become plain code, for example: Forward trade quotes to the insurer the same day')
    expect(text).toContain('2 questions waiting in the briefing.')
  })

  it('reads the board from the database', async () => {
    const tables: Record<string, Row[]> = { learning_events: [], learning_auto_confirm: [], learning_reviews: [], learning_questions: [], learning_lessons: [], health_suggestions: [] }
    const res = await getAutomationBoard.run({}, { supabase: fakeSupabase(tables), tenantId: 't1', userId: 'u1' } as never)
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('Nothing done this week yet')
    expect(res.text).toContain('No kind of step has a track record yet.')
  })
})
