import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { redoable, routePrompt, tellCard } from '../tell'
import type { ActionCard } from '../cards'

// Tell IRC on a card: one box — changes what's asked for, always learns

const S1 = '11111111-1111-1111-1111-111111111111'
const S2 = '22222222-2222-2222-2222-222222222222'
const card = (extra: Row = {}): Row => ({
  id: 'c1', tenant_id: 't1', job_id: null, source: 'email', source_ref: 'thread1', status: 'pending', category: 'other', title: 'Reply to Dave',
  description: 'Dave asked when the plumber is coming', situation: {}, ai_steps: [],
  steps: [{ id: S1, tool: 'send_email', summary: 'Reply to Dave with the plumber\'s day', args: {} }, { id: S2, tool: 'add_job_note', summary: 'Note the plumber\'s day', args: {} }],
  created_at: '2026-12-17T00:00:00Z', updated_at: '2026-12-17T00:00:00Z', ...extra,
})
const client = (route: Row) => {
  const create = vi.fn(async (_a: { messages: { content: string }[] }) => ({ stop_reason: 'tool_use', usage: {}, content: [{ type: 'tool_use', name: 'route', id: 'x', input: route }] }))
  return { client: { beta: { messages: { create } } } as never, create }
}
const deps = () => ({
  teach: vi.fn(async () => [{ id: 'l1', lesson: 'Dave likes it short', applies_when: 'writing to Dave', shared: true, tone: 'neutral' as const }]),
  resuggestStep: vi.fn(async () => ({ id: 'c1', steps: [] }) as never),
  resuggestCard: vi.fn(async () => ({ id: 'c1', steps: [] }) as never),
  addNote: vi.fn(async () => ({}) as never),
  skip: vi.fn(async () => true),
})

describe('tellCard', () => {
  it('changes just the step asked about, and learns without recording the instruction twice', async () => {
    const { client: c, create } = client({ change: 'step', step_id: S1 })
    const d = deps()
    const out = await tellCard(fakeSupabase({ action_queue: [card()] }) as never, 't1', 'u1', 'c1', 'Make it shorter and first-name — Dave likes it casual', { client: c, ...d })
    expect(out).toMatchObject({ change: 'step', step: 'Reply to Dave with the plumber\'s day', note: null })
    expect(d.resuggestStep).toHaveBeenCalledWith(expect.anything(), 't1', 'c1', S1, 'Make it shorter and first-name — Dave likes it casual', 'u1')
    expect(d.teach).toHaveBeenCalledWith(expect.anything(), 't1', 'u1', 'c1', expect.any(String), { recordEvent: false })
    expect(out.takeaways).toHaveLength(1)
    expect(create.mock.calls[0][0].messages[0].content).toContain(`id ${S2}: Note the plumber's day`)
  })

  it('redoes the whole card when that is asked for', async () => {
    const d = deps()
    const out = await tellCard(fakeSupabase({ action_queue: [card()] }) as never, 't1', 'u1', 'c1', 'Don\'t reply — add a note and chase the plumber Friday', { client: client({ change: 'card' }).client, ...d })
    expect(out.change).toBe('card')
    expect(d.resuggestCard).toHaveBeenCalledWith(expect.anything(), 't1', { cardId: 'c1' }, expect.any(String), 'u1')
    expect(d.resuggestStep).not.toHaveBeenCalled()
  })

  it('only teaches when it is about why the card is right — recorded as an instruction on the card', async () => {
    const d = deps()
    const out = await tellCard(fakeSupabase({ action_queue: [card()] }) as never, 't1', 'u1', 'c1', 'This is right — Castle always wants the excess confirmed first', { client: client({ change: 'none' }).client, ...d })
    expect(out).toMatchObject({ change: 'none', card: null })
    expect(d.teach).toHaveBeenCalledWith(expect.anything(), 't1', 'u1', 'c1', expect.any(String), {})
    expect(d.resuggestStep).not.toHaveBeenCalled()
    expect(d.resuggestCard).not.toHaveBeenCalled()
  })

  it('falls back to the step it was opened from when the model names one that is not there', async () => {
    const d = deps()
    await tellCard(fakeSupabase({ action_queue: [card()] }) as never, 't1', 'u1', 'c1', 'Send it to the strata manager', { client: client({ change: 'step', step_id: 'nope' }).client, stepId: S2, ...d })
    expect(d.resuggestStep).toHaveBeenCalledWith(expect.anything(), 't1', 'c1', S2, expect.any(String), 'u1')
  })

  it('keeps it as a lesson, with a note, when the AI can\'t redo the card', async () => {
    const d = deps()
    const out = await tellCard(fakeSupabase({ action_queue: [card({ source: 'email', source_ref: null })] }) as never, 't1', 'u1', 'c1', 'Drop the note', { client: client({ change: 'step', step_id: S2 }).client, ...d })
    expect(out.change).toBe('none')
    expect(out.note).toContain('can\'t redo this card')
    expect(d.resuggestStep).not.toHaveBeenCalled()
    expect(d.teach).toHaveBeenCalled()
  })

  it('a closed card is only taught from, without asking the model', async () => {
    const d = deps()
    const { client: c, create } = client({ change: 'card' })
    const out = await tellCard(fakeSupabase({ action_queue: [card({ status: 'done' })] }) as never, 't1', 'u1', 'c1', 'That was right', { client: c, ...d })
    expect(out.change).toBe('none')
    expect(create).not.toHaveBeenCalled()
  })

  it('a model that fails leaves it as teaching', async () => {
    const d = deps()
    const create = vi.fn(async () => { throw new Error('down') })
    const out = await tellCard(fakeSupabase({ action_queue: [card()], error_log: [] }) as never, 't1', 'u1', 'c1', 'Shorter please', { client: { beta: { messages: { create } } } as never, ...d })
    expect(out.change).toBe('none')
    expect(d.teach).toHaveBeenCalled()
  })

  it('keeps the news on the job and changes the step, from one message', async () => {
    const d = deps()
    const out = await tellCard(fakeSupabase({ action_queue: [card({ job_id: 'j1' })], jobs: [] }) as never, 't1', 'u1', 'c1', 'Rang Dave, he is away till Friday — make the reply about next week', { client: client({ change: 'step', step_id: S1, job_note: 'Rang Dave — away until Friday.' }).client, ...d })
    expect(d.addNote).toHaveBeenCalledWith(expect.anything(), { tenantId: 't1', userId: 'u1', jobId: 'j1', note: 'Rang Dave — away until Friday.', source: 'app' })
    expect(out).toMatchObject({ change: 'step', noted: 'Rang Dave — away until Friday.' })
    expect(d.resuggestStep).toHaveBeenCalled()
  })

  it('closes the card when it says it is dealt with, keeping the news and learning', async () => {
    const d = deps()
    const out = await tellCard(fakeSupabase({ action_queue: [card({ job_id: 'j1' })], jobs: [] }) as never, 't1', 'u1', 'c1', 'Sorted it with Dave on the phone', { client: client({ change: 'none', card_done: true, job_note: 'Sorted with Dave by phone.' }).client, ...d })
    expect(out.change).toBe('closed')
    expect(d.skip).toHaveBeenCalledWith(expect.anything(), 't1', 'c1', 'u1', 'done_elsewhere')
    expect(d.addNote).toHaveBeenCalled()
    expect(d.teach).toHaveBeenCalled()
    expect(d.resuggestCard).not.toHaveBeenCalled()
  })

  it('news on a job\'s card has its planner redo the card now', async () => {
    const d = deps()
    const out = await tellCard(fakeSupabase({ action_queue: [card({ job_id: 'j1', source: 'plan', source_ref: 'j1:job' })], jobs: [] }) as never, 't1', 'u1', 'c1', 'The plumber came yesterday', { client: client({ change: 'none', job_note: 'Plumber attended yesterday.' }).client, ...d })
    expect(out).toMatchObject({ change: 'card', noted: 'Plumber attended yesterday.' })
    expect(d.resuggestCard).toHaveBeenCalledWith(expect.anything(), 't1', { cardId: 'c1' }, 'The plumber came yesterday', 'u1')
  })

  it('doesn\'t add the note for someone who can\'t add job notes, and says so', async () => {
    const d = deps()
    const out = await tellCard(fakeSupabase({ action_queue: [card({ job_id: 'j1' })], jobs: [] }) as never, 't1', 'u1', 'c1', 'Rang Dave', { client: client({ change: 'none', job_note: 'Rang Dave.' }).client, mayNote: false, ...d })
    expect(d.addNote).not.toHaveBeenCalled()
    expect(out).toMatchObject({ noted: null, note: expect.stringContaining('can\'t add job notes') })
  })

  it('says which cards the AI can redo, and points the model at the step it was opened from', () => {
    expect(redoable({ source: 'email', source_ref: 't', status: 'pending' } as ActionCard)).toBe(true)
    expect(redoable({ source: 'followup', source_ref: null, status: 'done' } as ActionCard)).toBe(false)
    // A job's card is redone by its planner while it's on the list
    expect(redoable({ source: 'plan', source_ref: 'j:job', status: 'pending' } as ActionCard)).toBe(true)
    expect(redoable({ source: 'plan', source_ref: 'j:job', status: 'done' } as ActionCard)).toBe(false)
    expect(routePrompt(card() as ActionCard, 'x', S1)).toContain(`said it about the step with id ${S1}`)
  })
})
