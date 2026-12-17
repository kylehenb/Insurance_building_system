import { describe, it, expect } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { MAX_NOMINATIONS, lessonRef, nominateSettledRules, settledLessons } from '../settled'

// Settled rules into code: lessons followed again and again, never contradicted, put to the owner once

const NOW = new Date('2026-12-17T04:00:00Z')
const OLD = '2026-11-01T00:00:00Z'
const lesson = (id: string, extra: Row = {}): Row => ({
  id, tenant_id: 't1', feature: 'action_card', applies_when: 'a trade sends a quote', lesson: `Lesson ${id}`, status: 'active',
  support_count: 6, contradict_count: 0, provisional: false, created_at: OLD, ...extra,
})

describe('settled lessons', () => {
  it('finds the settled ones and puts each to the owner once, a few a night', async () => {
    const tables: Record<string, Row[]> = {
      learning_lessons: [
        lesson('s1', { support_count: 9 }), lesson('s2'), lesson('s3'), lesson('s4'), lesson('s5'),
        lesson('few', { support_count: 4 }),
        lesson('argued', { contradict_count: 1 }),
        lesson('new', { created_at: '2026-12-10T00:00:00Z' }),
        lesson('onejob', { applies_when: 'Sally emails about IRC1068' }),
        lesson('provisional', { provisional: true }),
        lesson('retired', { status: 'retired' }),
      ],
      health_suggestions: [
        { id: 'h1', tenant_id: 't1', kind: 'automation', status: 'dismissed', evidence: [{ id: lessonRef('s5'), text: '' }] },
      ],
    }
    const db = fakeSupabase(tables) as never
    const settled = await settledLessons(db, 't1', NOW)
    expect(settled.map(l => l.id)).toEqual(['s1', 's2', 's3', 's4', 's5'])
    expect(settled.find(l => l.id === 's5')?.suggestion).toEqual({ id: 'h1', status: 'dismissed' })

    expect(await nominateSettledRules(db, 't1', NOW)).toBe(MAX_NOMINATIONS)
    const added = tables.health_suggestions.filter(s => s.id !== 'h1')
    expect(added[0]).toMatchObject({ kind: 'automation', effort: 'small', title: 'Make it permanent: Lesson s1' })
    expect(String(added[0].why)).toContain('followed this 9 times')
    expect(added.map(s => (s.evidence as Row[])[0].id)).toEqual(['lesson:s1', 'lesson:s2', 'lesson:s3'])

    // The next night: the last one left; then nothing (the dismissed one is never raised again)
    expect(await nominateSettledRules(db, 't1', NOW)).toBe(1)
    expect(await nominateSettledRules(db, 't1', NOW)).toBe(0)
  })
})
