import { describe, it, expect } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { backfillStepRecords } from '../backfill'
import { SKIP_REASONS } from '@/lib/actions/learning'

// A head start from history: past card decisions broken into step records by today's rules

const step = (id: string, tool: string, args: Row = {}, status?: string) => ({ id, tool, summary: `${tool} ${id}`, args, ...(status ? { status } : {}) })
const card = (id: string, ai: Row[], steps: Row[], extra: Row = {}): Row =>
  ({ id, tenant_id: 't1', job_id: null, status: 'done', category: 'other', situation: { kind: 'email' }, ai_steps: ai, steps, created_at: '2026-11-01T00:00:00Z', ...extra })
const decided = (id: string, outcome: string, at: string, instruction: string | null = null): Row =>
  ({ tenant_id: 't1', feature: 'action_card', source_id: id, outcome, instruction, user_id: 'u1', created_at: at })

describe('backfillStepRecords', () => {
  it('records each past step as it went, dated when the card was decided, and never twice', async () => {
    const tables: Record<string, Row[]> = {
      action_queue: [
        // Confirmed: one note ran unchanged, one was rewritten, one dropped
        card('c1', [step('a', 'add_job_note', { note: 'x' }), step('b', 'add_job_note', { note: 'y' }), step('c', 'add_todo', { text: 't' })],
          [step('a', 'add_job_note', { note: 'x' }, 'done'), step('b', 'add_job_note', { note: 'changed' }, 'done'), step('c', 'add_todo', { text: 't' }, 'skipped')]),
        // Cleared with no reason: its steps were skipped
        card('c2', [step('a', 'set_follow_up')], [step('a', 'set_follow_up')], { status: 'skipped' }),
        // Cleared as done another way: says nothing about its steps
        card('c3', [step('a', 'add_todo')], [step('a', 'add_todo')], { status: 'skipped' }),
        // Still open: may yet change
        card('c4', [step('a', 'add_todo')], [step('a', 'add_todo')], { status: 'pending' }),
        // Midcity
        card('c5', [step('a', 'add_todo')], [step('a', 'add_todo', {}, 'done')], { situation: { insurer: 'Midcity' } }),
        // No record of the AI's own steps
        card('c6', [], [step('a', 'add_todo', {}, 'done')]),
        // Already has step records
        card('c7', [step('a', 'add_todo')], [step('a', 'add_todo', {}, 'done')]),
      ],
      learning_events: [
        decided('c1', 'instructed', '2026-11-02T00:00:00Z'),
        decided('c1', 'edited', '2026-11-03T00:00:00Z'),
        decided('c2', 'skipped', '2026-11-04T00:00:00Z'),
        decided('c3', 'skipped', '2026-11-05T00:00:00Z', SKIP_REASONS.done_elsewhere),
        decided('c4', 'skipped', '2026-11-05T00:00:00Z'),
        decided('c5', 'accepted', '2026-11-05T00:00:00Z'),
        decided('c6', 'accepted', '2026-11-05T00:00:00Z'),
        decided('c7', 'accepted', '2026-11-05T00:00:00Z'),
        { tenant_id: 't1', feature: 'action_step', source_id: 'c7', outcome: 'accepted', kind: 'add_todo', created_at: '2026-11-05T00:00:00Z' },
      ],
    }
    const db = fakeSupabase(tables) as never
    const result = await backfillStepRecords(db, 't1')
    expect(result).toMatchObject({ cards: 2, steps: 4 })
    expect(result.kinds.sort()).toEqual(['add_job_note', 'add_todo', 'set_follow_up'])

    const added = tables.learning_events.filter(e => e.feature === 'action_step' && e.source_id !== 'c7')
    expect(added.map(e => [e.source_id, e.kind, e.outcome, e.created_at])).toEqual([
      ['c1', 'add_job_note', 'accepted', '2026-11-03T00:00:00Z'],
      ['c1', 'add_job_note', 'edited', '2026-11-03T00:00:00Z'],
      ['c1', 'add_todo', 'skipped', '2026-11-03T00:00:00Z'],
      ['c2', 'set_follow_up', 'skipped', '2026-11-04T00:00:00Z'],
    ])
    expect(added.every(e => (e.situation as Row).backfilled === 'yes')).toBe(true)

    // A second run finds nothing to do
    expect(await backfillStepRecords(db, 't1')).toMatchObject({ cards: 0, steps: 0 })
  })
})
