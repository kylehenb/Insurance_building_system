import { describe, it, expect, beforeEach, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// IRC's private guess (§24.12): frozen when the office first acts on a job
// whose card's type is being watched, graded once the job goes quiet, and
// recorded as a learning case — the whole session as one teaching example.

const aiCalls: Row[] = []
const logError = vi.fn(async () => {})
vi.mock('@/lib/health/errors', () => ({ logError }))
vi.mock('@/lib/health/ai-usage', () => ({ trackAi: async (meta: Row, call: () => Promise<unknown>) => { aiCalls.push(meta); return call() } }))

const { snapshotGuess, gradeQuietGuesses, recordSupervisedGrade, formatGuessCases, QUIET_MS } = await import('../guesses')
const { readyToTry, slippedBack, readyAlone } = await import('../stages')

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables) as never
const AT = new Date('2026-12-20T02:00:00Z')

const reply = (input: Row) => ({ content: [{ type: 'tool_use', name: 'grade_guess', input }], usage: { input_tokens: 10, output_tokens: 5 } })
const client = (input: Row) => ({ beta: { messages: { create: vi.fn(async (_req: Row) => reply(input)) } } })

const jobCard = (extra: Row = {}): Row => ({
  id: 'card1', tenant_id: 't1', job_id: 'j1', source: 'plan', source_ref: 'j1:job', status: 'pending', title: 'Send the work orders',
  created_at: '2026-12-19T00:00:00Z',
  situation: { type: 'paperwork_signed', line: 'Signed and paid; no trades booked', insurer: 'Castle' },
  steps: [{ id: 's1', tool: 'send_work_order', summary: 'Send the plumber\'s work order', args: { trade: 'Dave Plumbing', to: 'dave@plumb.com' } }],
  ...extra,
})

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  aiCalls.length = 0
  logError.mockClear()
  tables.action_queue = [jobCard()]
  tables.card_stages = []
  tables.card_guesses = []
  tables.jobs = [{ id: 'j1', tenant_id: 't1', insurer: 'Castle' }]
})

describe('freezing the guess', () => {
  it('takes the watched job card\'s steps when the office first acts, then keeps its clock running', async () => {
    expect(await snapshotGuess(db, { tenantId: 't1', jobId: 'j1', at: AT })).toBe('taken')
    const g = tables.card_guesses[0]
    expect(g).toMatchObject({ card_id: 'card1', situation_type: 'paperwork_signed', stage: 'watch', situation_line: 'Signed and paid; no trades booked', title: 'Send the work orders', taken_at: AT.toISOString() })
    expect(g.steps).toEqual([{ tool: 'send_work_order', summary: 'Send the plumber\'s work order', args: { trade: 'Dave Plumbing', to: 'dave@plumb.com' } }])
    const later = new Date(AT.getTime() + 600_000)
    expect(await snapshotGuess(db, { tenantId: 't1', jobId: 'j1', at: later })).toBe('extended')
    expect(tables.card_guesses).toHaveLength(1)
    expect(tables.card_guesses[0].last_action_at).toBe(later.toISOString())
  })

  it('takes none for a type IRC is already trying, or with no card open', async () => {
    tables.card_stages = [{ tenant_id: 't1', situation_type: 'paperwork_signed', stage: 'supervised' }]
    expect(await snapshotGuess(db, { tenantId: 't1', jobId: 'j1', at: AT })).toBe('none')
    tables.card_stages = []
    tables.action_queue = []
    expect(await snapshotGuess(db, { tenantId: 't1', jobId: 'j1', at: AT })).toBe('none')
    expect(tables.card_guesses).toEqual([])
  })
})

describe('grading', () => {
  beforeEach(async () => {
    await snapshotGuess(db, { tenantId: 't1', jobId: 'j1', at: AT })
    tables.learning_events = [
      { tenant_id: 't1', feature: 'office_action', source_id: 'j1', kind: 'send_work_order', created_at: AT.toISOString(), situation_text: 'work order sent to the trade on IRC1: Dave Plumbing', final: { event: 'send_work_order', facts: { to: 'dave@plumb.com' } }, instruction: 'send Dave his work order, start after 6 Jan' },
      { tenant_id: 't1', feature: 'office_action', source_id: 'j1', kind: 'send_email', created_at: new Date(AT.getTime() + 60_000).toISOString(), situation_text: 'email sent on IRC1: start dates', final: { event: 'send_email', facts: { to: 'wendy@home.com', body: 'Hi Wendy, trades start after 6 Jan.' } }, instruction: 'and let Wendy know' },
      { tenant_id: 't1', feature: 'office_action', source_id: 'other', kind: 'send_email', created_at: AT.toISOString(), situation_text: 'another job', final: null, instruction: null },
    ]
  })

  it('waits until the job has gone quiet', async () => {
    const c = client({ grade: 'close', reason: 'Right trade, but the owner also told the homeowner' })
    expect(await gradeQuietGuesses(db, { client: c as never, at: new Date(AT.getTime() + QUIET_MS - 60_000) })).toBe(0)
    expect(c.beta.messages.create).not.toHaveBeenCalled()
  })

  it('grades the guess against everything the office did, and records the whole session as a case', async () => {
    const c = client({ grade: 'close', reason: 'Right trade, but the owner also told the homeowner' })
    expect(await gradeQuietGuesses(db, { client: c as never, at: new Date(AT.getTime() + QUIET_MS + 60_000) })).toBe(1)
    const prompt = String((c.beta.messages.create.mock.calls[0][0] as { messages: { content: string }[] }).messages[0].content)
    expect(prompt).toContain('THE SITUATION: Signed and paid; no trades booked')
    expect(prompt).toContain('- Send the plumber\'s work order')
    expect(prompt).toContain('Hi Wendy, trades start after 6 Jan.')
    expect(prompt).toContain('The owner said: "and let Wendy know"')
    expect(prompt).not.toContain('another job')
    expect(aiCalls[0]).toMatchObject({ feature: 'card-guess-grade', model: 'claude-haiku-5-5', jobId: 'j1' })
    expect(tables.card_guesses[0]).toMatchObject({ grade: 'close', grade_reason: 'Right trade, but the owner also told the homeowner' })
    const ev = tables.learning_events.find(e => e.feature === 'card_guess')!
    expect(ev).toMatchObject({ kind: 'paperwork_signed', outcome: 'edited', situation_text: 'Signed and paid; no trades booked', instruction: 'send Dave his work order, start after 6 Jan / and let Wendy know' })
    expect((ev.situation as Row).type).toBe('paperwork_signed')
    expect(ev.changes).toContain('IRC\'s guess was close: Right trade, but the owner also told the homeowner')
    // Graded once
    expect(await gradeQuietGuesses(db, { client: c as never, at: new Date(AT.getTime() + 2 * QUIET_MS) })).toBe(0)
  })

  it('reads graded cases back for the planner', () => {
    const text = formatGuessCases([{ situation_text: 'Signed and paid', changes: ['IRC\'s guess was wrong: missed the homeowner'], instruction: 'tell Wendy', created_at: AT.toISOString() }])
    expect(text).toContain('HOW THE OWNER HANDLED SIMILAR SITUATIONS THEMSELVES')
    expect(text).toContain('- IRC\'s guess was wrong: missed the homeowner')
    expect(text).toContain('The owner said: "tell Wendy"')
    expect(formatGuessCases([])).toBe('')
  })
})

describe('supervised attempts', () => {
  it('are graded by what was done with the prepared card', async () => {
    tables.card_stages = [{ tenant_id: 't1', situation_type: 'paperwork_signed', stage: 'supervised' }]
    expect(await recordSupervisedGrade(db, jobCard() as never, 'accepted', AT)).toBe('right')
    expect(await recordSupervisedGrade(db, jobCard() as never, 'edited', AT)).toBe('close')
    expect(await recordSupervisedGrade(db, jobCard() as never, 'skipped', AT)).toBe('wrong')
    expect(tables.card_guesses.map(g => [g.stage, g.grade])).toEqual([['supervised', 'right'], ['supervised', 'close'], ['supervised', 'wrong']])
  })

  it('aren\'t recorded for a watched type', async () => {
    expect(await recordSupervisedGrade(db, jobCard() as never, 'accepted', AT)).toBeNull()
    expect(tables.card_guesses).toEqual([])
  })
})

describe('the bars', () => {
  it('starts trying at right or close in 2 of the last 3', () => {
    expect(readyToTry(['right', 'close'])).toBe(false)
    expect(readyToTry(['right', 'wrong', 'close'])).toBe(true)
    expect(readyToTry(['wrong', 'wrong', 'right', 'right'])).toBe(false)
  })

  it('drops back when supervised attempts slip below it', () => {
    expect(slippedBack(['wrong', 'wrong', 'right'])).toBe(true)
    expect(slippedBack(['wrong', 'right', 'right'])).toBe(false)
    expect(slippedBack(['wrong', 'wrong'])).toBe(false)
  })

  it('runs alone only once a long run is sent untouched, more for riskier types', () => {
    expect(readyAlone('book_trades', Array(20).fill('right'))).toBe(true)
    expect(readyAlone('book_trades', Array(10).fill('right'))).toBe(false)
    expect(readyAlone('insurer_request', Array(20).fill('right'))).toBe(false)
    expect(readyAlone('book_trades', [...Array(14).fill('right'), ...Array(6).fill('close')])).toBe(false)
  })
})
