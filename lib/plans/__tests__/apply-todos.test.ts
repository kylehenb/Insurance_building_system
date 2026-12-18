import { describe, it, expect } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { applyPlan } from '../apply'
import { isPersonsOwn } from '@/lib/actions/cards'

// The job's card and other open cards (tech spec §26.4): IRC closes what it made itself when the
// plan says it's done or covered — the office's own to-dos too; only starred cards (or ones with steps run) just get a note

const todo = (id: string, follow_up: Row, extra: Row = {}): Row => ({
  id, tenant_id: 't1', job_id: 'j1', source: 'followup', source_ref: null, status: 'pending', title: `To-do ${id}`, description: null,
  steps: [], follow_up, starred_by: null, created_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:00:00Z', ...extra,
})

describe('isPersonsOwn', () => {
  it('is a to-do or reminder a person set, or a starred card — not a to-do IRC made from a promise', () => {
    expect(isPersonsOwn(todo('a', { kind: 'todo', todo: { mode: 'remind' } }) as never)).toBe(true)
    expect(isPersonsOwn(todo('b', { kind: 'todo', todo: { mode: 'do' }, promise: { evidence: 'I\'ll send it', message_id: 'm1' } }) as never)).toBe(false)
    expect(isPersonsOwn(todo('c', { kind: 'todo', promise: { evidence: null, message_id: 'm1' } }, { starred_by: 'u1' }) as never)).toBe(true)
    expect(isPersonsOwn({ source: 'plan', follow_up: null, starred_by: null } as never)).toBe(false)
  })
})

describe('applyPlan on a job\'s other cards', () => {
  it('closes to-dos the plan says are done or covered — promises and the office\'s own — and only notes starred ones', async () => {
    const promise = { kind: 'todo', todo: { mode: 'do' }, promise: { evidence: 'I\'ll send the quote', message_id: 'm1' } }
    const cards = [
      todo('p1', promise),
      todo('p2', promise),
      todo('own', { kind: 'todo', todo: { mode: 'remind' } }),
      todo('starred', promise, { starred_by: 'u1' }),
    ]
    const tables: Record<string, Row[]> = { action_queue: cards.map(c => ({ ...c })), jobs: [{ id: 'j1', tenant_id: 't1' }] }
    const db = fakeSupabase(tables) as never
    const result = await applyPlan(db, {
      tenantId: 't1', job: { id: 'j1', job_number: 'IRC1013' }, open: cards as never, plan: {} as never,
      card: { title: 'Send the completion check', brief: 'x', desk: [] } as never, steps: [], kept: new Set(),
      verdicts: [
        { card_id: 'p1', verdict: 'done', reason: 'the quote went on 6 Dec' },
        { card_id: 'p2', verdict: 'covered', reason: 'the card\'s email does it' },
        { card_id: 'own', verdict: 'done', reason: 'the call happened' },
        { card_id: 'starred', verdict: 'done', reason: 'sent' },
      ] as never,
      at: new Date('2026-12-18T00:00:00Z'),
    })
    const row = (id: string) => tables.action_queue.find(c => c.id === id)!
    expect(row('p1')).toMatchObject({ status: 'done', outcome: 'Looks done: the quote went on 6 Dec' })
    expect(row('p2')).toMatchObject({ status: 'no_action', outcome: 'Same as another card: "Send the completion check"' })
    expect(row('own')).toMatchObject({ status: 'done', outcome: 'Looks done: the call happened' })
    expect(row('starred').status).toBe('pending')
    expect(String(row('starred').description)).toContain('IRC\'s plan thinks this may be done')
    expect(result).toMatchObject({ closed: 3, noted: 1 })
  })
})
