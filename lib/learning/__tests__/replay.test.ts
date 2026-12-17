import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { parseReplay, replayCheck, REPLAY_CASES } from '../replay'

// The replay check tests proposed lessons against the office's own recent
// decisions before they're used.

describe('replayCheck', () => {
  const candidates = [{ applies_when: 'Castle emails', lesson: 'cc the broker' }]

  it('passes everything with no past decisions to test against, without asking the model', async () => {
    const create = vi.fn()
    const out = await replayCheck(fakeSupabase({ learning_events: [] }) as never, { tenantId: 't1', feature: 'action_card', candidates, client: { beta: { messages: { create } } } as never })
    expect(out).toEqual([{ candidate: candidates[0], conflicts: [] }])
    expect(create).not.toHaveBeenCalled()
  })

  it('reads the office\'s decisions — not runs IRC did by itself — and maps conflicts back to them', async () => {
    const NOW = new Date('2026-12-17T00:00:00Z')
    const events: Row[] = [
      { id: 'e1', tenant_id: 't1', feature: 'action_card', outcome: 'accepted', situation_text: 'Castle email', changes: [], created_at: '2026-12-10T00:00:00Z' },
      { id: 'e2', tenant_id: 't1', feature: 'action_card', outcome: 'auto', situation_text: 'ran by itself', changes: [], created_at: '2026-12-11T00:00:00Z' },
      { id: 'e3', tenant_id: 't2', feature: 'action_card', outcome: 'edited', situation_text: 'another company', changes: [], created_at: '2026-12-12T00:00:00Z' },
    ]
    const create = vi.fn(async (_a: { messages: { content: string }[] }) => ({
      stop_reason: 'end_turn', usage: {},
      content: [{ type: 'text', text: JSON.stringify({ results: [{ lesson: 'C1', conflicts: [{ case: 'R1', why: 'sent without the broker' }, { case: 'R9', why: 'made up' }] }] }) }],
    }))
    const out = await replayCheck(fakeSupabase({ learning_events: events }) as never, { tenantId: 't1', feature: 'action_card', candidates, client: { beta: { messages: { create } } } as never, now: NOW })
    const prompt = create.mock.calls[0][0].messages[0].content
    expect(prompt).toContain('C1 When: Castle emails')
    expect(prompt).toContain('R1 (2026-12-10, accepted) Castle email')
    expect(prompt).not.toContain('ran by itself')
    expect(prompt).not.toContain('another company')
    expect(out[0].conflicts).toEqual([{ case_id: 'e1', situation: 'Castle email', why: 'sent without the broker' }])
    expect(REPLAY_CASES).toBeGreaterThanOrEqual(50)
  })

  it('reads the answer defensively', () => {
    expect(parseReplay('not json')).toEqual([])
    expect(parseReplay(JSON.stringify({ results: [{ lesson: 'C1', conflicts: [{ case: 'R2' }, { why: 'no case' }] }, { nope: 1 }] }))).toEqual([{ lesson: 'C1', conflicts: [{ case: 'R2', why: '' }] }])
  })
})
