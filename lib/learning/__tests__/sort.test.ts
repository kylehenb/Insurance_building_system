import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Sorting what the owner says (plan Phase 2; tech spec §24.9): what's said as
// a rule is kept as one; what IRC infers works at once but is provisional,
// with any question held for the briefing; a high-stakes contradiction by
// voice is asked straight away before anything is kept, and the answer
// settles it.

const tables: Record<string, Row[]> = {}
vi.mock('@/lib/health/ai-usage', () => ({ trackAi: (_m: unknown, fn: () => unknown) => fn() }))
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))
const { sortSaid, worthSorting, briefingQuestions } = await import('../sort')
const { savePage } = await import('@/lib/manual/pages')

function model(input: Row) {
  const create = vi.fn(async () => ({ content: [{ type: 'tool_use', id: 't', name: 'sort_what_was_said', input }] }))
  return { client: { beta: { messages: { create } } } as never, create }
}
const prompt = (create: ReturnType<typeof model>['create'], i = 0) => ((create.mock.calls[i] as unknown[])[0] as { messages: { content: string }[] }).messages[0].content
const db = () => fakeSupabase(tables) as never
const base = { tenantId: 't1', userId: 'u1' }
const casual = { lesson: 'Keep emails to Dave casual.', applies_when: 'Emails to Dave (Brush Bros)', shared: true, tone: 'neutral' }

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.learning_lessons = []
  tables.learning_events = []
  tables.learning_questions = []
  tables.manual_pages = []
  tables.manual_page_versions = []
})

describe('worthSorting', () => {
  it('skips a yes, a thanks and a plain question; keeps corrections and rules', () => {
    expect(worthSorting('yes send it')).toBe(false)
    expect(worthSorting('Okay go ahead with that one')).toBe(false)
    expect(worthSorting('what is on for today at Chadwick Street?')).toBe(false)
    expect(worthSorting('no, Dave likes it casual, write it like a mate')).toBe(true)
    expect(worthSorting('can you always copy the assessor in on Allianz?')).toBe(true)
  })
})

describe('sortSaid', () => {
  it('keeps what was said as a rule, records the words, and gives a Noted line', async () => {
    const { client, create } = model({ decision: 'situation', stakes: 'low', certain: true, points: [casual], noted: 'Noted: casual with Dave.' })
    const out = await sortSaid(db(), { ...base, said: 'Always keep it casual with Dave at Brush Bros.', source: 'pass_on', claudeRead: 'situation', about: 'Dave', during: 'replying to Dave on IRC1068', client })
    expect(out).toMatchObject({ decision: 'situation', noted: 'Noted: casual with Dave.', ask_now: null, later_question: null })
    expect(tables.learning_lessons).toHaveLength(1)
    expect(tables.learning_lessons[0]).toMatchObject({ feature: 'office', source: 'taught', status: 'active', provisional: false })
    expect(tables.learning_events[0]).toMatchObject({ feature: 'office', kind: 'pass_on', outcome: 'instructed', instruction: 'Always keep it casual with Dave at Brush Bros.' })
    expect(prompt(create)).toContain('replying to Dave on IRC1068')
    expect(prompt(create)).toContain("Claude's read: situation")
  })

  it('reads the manual pages that apply and the current lessons', async () => {
    await savePage(db(), 't1', { path: 'people/brush-bros', title: 'Dave at Brush Bros', body: 'Painter. Formal emails.', keys: ['dave'], updatedBy: 'seed', reason: 'First draft' })
    tables.learning_lessons.push({ id: 'l1', tenant_id: 't1', feature: 'office', status: 'active', applies_when: 'Any email', lesson: 'Sign off as the office.', updated_at: '2026-12-01' })
    const { client, create } = model({ decision: 'nothing', stakes: 'low', certain: false, points: [] })
    const out = await sortSaid(db(), { ...base, said: 'Dave is easy going these days you know', source: 'chat', about: 'Dave', client })
    expect(out.decision).toBe('nothing')
    expect(out.noted).toBeNull()
    expect(tables.learning_lessons).toHaveLength(1)
    expect(prompt(create)).toContain('Painter. Formal emails.')
    expect(prompt(create)).toContain('L1 When: Any email — Sign off as the office.')
    expect(prompt(create)).toContain("typed in IRC's chat")
  })

  it('keeps an inferred rule provisionally and holds its question for the briefing', async () => {
    const { client } = model({ decision: 'situation', stakes: 'low', certain: false, points: [casual], question: 'Just this job with Dave, or always?' })
    const out = await sortSaid(db(), { ...base, said: 'Make it casual for Dave, he hates the formal stuff', source: 'owner_said', client })
    expect(out.saved[0].provisional).toBe(true)
    expect(tables.learning_lessons[0].provisional).toBe(true)
    expect(out.later_question?.question).toBe('Just this job with Dave, or always?')
    expect(tables.learning_questions[0]).toMatchObject({ ask: 'briefing', status: 'open', lesson_ids: [out.saved[0].id] })
    expect(out.ask_now).toBeNull()
  })

  it('asks straight away by voice when it goes against the office at high stakes, then the answer settles it', async () => {
    const insurerRule = { lesson: 'Send Allianz quotes without the builder\'s margin shown.', applies_when: 'Allianz quotes', shared: true, tone: 'negative' }
    const first = model({ decision: 'workflow', stakes: 'high', certain: true, points: [insurerRule], contradicts: 'The margin is always shown', question: 'Last month you said always show the margin — has that changed for Allianz?' })
    const out = await sortSaid(db(), { ...base, said: 'Don\'t show the margin on Allianz quotes', source: 'pass_on', client: first.client })
    expect(out.ask_now?.question).toContain('has that changed')
    expect(out.saved).toEqual([])
    expect(tables.learning_lessons).toHaveLength(0)
    expect(tables.learning_questions[0]).toMatchObject({ ask: 'now', stakes: 'high', pending: [insurerRule] })

    const answer = model({ decision: 'workflow', stakes: 'high', certain: false, points: [insurerRule], question: 'Are you sure?' })
    const settled = await sortSaid(db(), { ...base, said: 'Yes, from now on for Allianz only', source: 'pass_on', questionId: out.ask_now!.question_id, client: answer.client })
    expect(prompt(answer.create)).toContain('THE QUESTION IRC ASKED')
    expect(prompt(answer.create)).toContain('Send Allianz quotes without')
    // An answer is the owner's word: kept firmly, and nothing more is asked
    expect(settled.ask_now).toBeNull()
    expect(settled.later_question).toBeNull()
    expect(tables.learning_lessons[0]).toMatchObject({ provisional: false, applies_when: 'Allianz quotes' })
    expect(tables.learning_questions).toHaveLength(1)
    expect(tables.learning_questions[0]).toMatchObject({ status: 'answered', answer: 'Yes, from now on for Allianz only' })
  })

  it('never asks straight away from owner_said or the chat — the question waits for the briefing', async () => {
    const { client } = model({ decision: 'big', stakes: 'high', certain: true, points: [casual], contradicts: 'x', question: 'That changes three stages — right?' })
    const out = await sortSaid(db(), { ...base, said: 'From now on we invoice before the trades finish', source: 'owner_said', client })
    expect(out.ask_now).toBeNull()
    expect(out.later_question).not.toBeNull()
    expect(tables.learning_lessons).toHaveLength(1)
  })

  it('confirms a provisional lesson and retires one that was only that time', async () => {
    tables.learning_lessons.push(
      { id: 'l1', tenant_id: 't1', feature: 'office', status: 'active', provisional: true, applies_when: 'Emails to Dave', lesson: 'Casual.', updated_at: '2026-12-02' },
      { id: 'l2', tenant_id: 't1', feature: 'office', status: 'active', provisional: true, applies_when: 'Suncorp make safes', lesson: 'Call first.', updated_at: '2026-12-01' },
    )
    const { client } = model({ decision: 'nothing', stakes: 'low', certain: true, points: [], confirm: ['L1'], drop: ['L2'] })
    const out = await sortSaid(db(), { ...base, said: 'Dave yes always casual, and the Suncorp call thing was just that one job', source: 'pass_on', client })
    expect(tables.learning_lessons.find(l => l.id === 'l1')).toMatchObject({ status: 'active', provisional: false })
    expect(tables.learning_lessons.find(l => l.id === 'l2')).toMatchObject({ status: 'retired' })
    expect(out.dropped).toEqual(['l2'])
    expect(out.noted).toContain('Noted')
  })

  it('a reply it can\'t read keeps nothing', async () => {
    const create = vi.fn(async () => ({ content: [{ type: 'text', text: 'hmm' }] }))
    const out = await sortSaid(db(), { ...base, said: 'Always copy the assessor in', source: 'pass_on', client: { beta: { messages: { create } } } as never })
    expect(out.decision).toBe('nothing')
    expect(tables.learning_lessons).toHaveLength(0)
  })
})

describe('briefingQuestions', () => {
  it('gives the questions not yet asked, marks them asked, asks again after two days and drops old ones', async () => {
    const now = new Date('2026-12-20T00:00:00Z')
    tables.learning_questions.push(
      { id: 'q1', tenant_id: 't1', status: 'open', question: 'New?', stakes: 'low', asked_at: null, created_at: '2026-12-19T00:00:00Z' },
      { id: 'q2', tenant_id: 't1', status: 'open', question: 'Asked yesterday?', stakes: 'low', asked_at: '2026-12-19T00:00:00Z', created_at: '2026-12-18T00:00:00Z' },
      { id: 'q3', tenant_id: 't1', status: 'open', question: 'Asked last week?', stakes: 'high', asked_at: '2026-12-13T00:00:00Z', created_at: '2026-12-12T00:00:00Z' },
      { id: 'q4', tenant_id: 't1', status: 'open', question: 'Ancient?', stakes: 'low', asked_at: null, created_at: '2026-11-01T00:00:00Z' },
    )
    const out = await briefingQuestions(db(), 't1', { now })
    expect(out.map(q => q.id)).toEqual(['q3', 'q1'])
    expect(tables.learning_questions.find(q => q.id === 'q1')!.asked_at).toBe(now.toISOString())
    expect(tables.learning_questions.find(q => q.id === 'q4')!.status).toBe('dropped')
    expect(await briefingQuestions(db(), 't1', { now })).toEqual([])
  })
})
