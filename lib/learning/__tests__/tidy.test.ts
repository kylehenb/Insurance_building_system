import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

vi.mock('@/lib/health/errors', () => ({ logError: async () => {} }))
const { askAboutSilentEdits, tidyJobLessons, MAX_EDIT_QUESTIONS } = await import('../tidy')

// The nightly tidy: lessons about one job end with it, and a silent edit is
// asked about once.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)
const NOW = new Date('2026-12-17T20:00:00Z')
const CARD = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
})

describe('tidyJobLessons', () => {
  it('retires a lesson once every job it names has closed, brings it back if one reopens, and leaves the rest', async () => {
    tables.jobs = [
      { tenant_id: 't1', job_number: 'IRC1068', phase: 'closed' },
      { tenant_id: 't1', job_number: 'IRC1011', phase: 'closed' },
      { tenant_id: 't1', job_number: 'IRC1013', phase: 'in_repair' },
    ]
    tables.learning_lessons = [
      { id: 'a', tenant_id: 't1', applies_when: 'Cards on IRC1068 about Sally', status: 'active', retired_reason: null },
      { id: 'b', tenant_id: 't1', applies_when: 'Cards on IRC1011 or IRC1013', status: 'active', retired_reason: null },
      { id: 'c', tenant_id: 't1', applies_when: 'Castle emails', status: 'active', retired_reason: null },
      { id: 'd', tenant_id: 't1', applies_when: 'Cards on IRC9999 (no such job)', status: 'active', retired_reason: null },
    ]
    expect(await tidyJobLessons(db as never, 't1', NOW)).toEqual({ retired: 1, restored: 0 })
    expect(tables.learning_lessons.map(l => l.status)).toEqual(['retired', 'active', 'active', 'active'])
    expect(tables.learning_lessons[0].retired_reason).toBe('The job it was about closed (IRC1068)')

    tables.jobs[0].phase = 'invoicing'
    expect(await tidyJobLessons(db as never, 't1', NOW)).toEqual({ retired: 0, restored: 1 })
    expect(tables.learning_lessons[0]).toMatchObject({ status: 'active', retired_reason: null })
  })

  it('never brings back a lesson retired for another reason', async () => {
    tables.jobs = [{ tenant_id: 't1', job_number: 'IRC1068', phase: 'in_repair' }]
    tables.learning_lessons = [{ id: 'a', tenant_id: 't1', applies_when: 'IRC1068 cards', status: 'retired', retired_reason: 'Contradicted more often than borne out' }]
    expect(await tidyJobLessons(db as never, 't1', NOW)).toEqual({ retired: 0, restored: 0 })
  })
})

describe('askAboutSilentEdits', () => {
  const edit = (n: number, extra: Row = {}): Row => ({
    id: `e${n}`, tenant_id: 't1', feature: 'action_card', outcome: 'edited', source_id: CARD(n), user_id: 'u1',
    situation: { sender_name: 'Sally Roxburgh', insurer: 'Castle Insurance' }, situation_text: 'Email from Sally',
    changes: ['Reply: cc changed from (nothing) to broker@bms.com.au'], created_at: new Date(NOW.getTime() - n * 3_600_000).toISOString(), ...extra,
  })

  it('asks once about a card changed without a word, in the briefing, with what changed and who it was with', async () => {
    tables.learning_events = [edit(1)]
    tables.action_queue = [{ id: CARD(1), tenant_id: 't1', title: 'Update Sally on IRC1068' }]
    expect(await askAboutSilentEdits(db as never, 't1', NOW)).toBe(1)
    expect(tables.learning_questions[0]).toMatchObject({
      question: 'On "Update Sally on IRC1068" you changed it before it went: Reply: cc changed from (nothing) to broker@bms.com.au. Is that how it should always be with Sally Roxburgh, or was it just this once?',
      ask: 'briefing', stakes: 'low', status: 'open', about: 'Sally Roxburgh',
    })
    expect(tables.learning_questions[0].during).toContain(`(card ${CARD(1)})`)
    // Not asked twice
    expect(await askAboutSilentEdits(db as never, 't1', NOW)).toBe(0)
  })

  it('doesn\'t ask when the office said why, about Midcity\'s cards, about old edits, or more than a few a night', async () => {
    tables.learning_events = [
      edit(1), { id: 'i1', tenant_id: 't1', feature: 'action_card', outcome: 'instructed', source_id: CARD(1), created_at: NOW.toISOString() },
      edit(2, { situation: { insurer: 'Midcity' } }),
      edit(3, { created_at: '2026-12-01T00:00:00Z' }),
      edit(4), edit(5), edit(6), edit(7),
    ]
    expect(await askAboutSilentEdits(db as never, 't1', NOW)).toBe(MAX_EDIT_QUESTIONS)
    expect(tables.learning_questions.map(q => (q.during as string).match(/card (\S+)\)/)![1])).toEqual([CARD(4), CARD(5), CARD(6)])
  })
})
