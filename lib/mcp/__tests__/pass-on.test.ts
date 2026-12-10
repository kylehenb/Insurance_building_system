import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'

// Claude passes on what the owner says (plan Phase 2; tech spec §10b, §24.9):
// pass_on by voice, owner_said on every tool that changes or sends
// something (taken off before the tool runs, kept with the activity entry
// and sorted after the reply), questions in the briefing, and update_manual.

const tables: Record<string, Row[]> = {}
const sortSaid = vi.fn()
const later = vi.fn((_source: string, task: () => Promise<unknown>) => { void task() })
const recordVoiceCall = vi.fn(async () => {})
const writeManual = vi.fn(async () => ({ mode: 'update', changed: [] }))
const debrief = vi.fn()
let level = 'allowed'

// (worthSorting itself is tested in lib/learning/__tests__/sort.test.ts)
vi.mock('@/lib/learning/sort', () => ({
  CLAUDE_READS: ['one_off', 'situation', 'workflow', 'big', 'feedback'], sortSaid, mayTeach: async () => level === 'allowed',
  worthSorting: (s: string) => s.split(' ').length > 3 && !/^yes\b/i.test(s),
  briefingQuestions: async () => [{ id: 'q1', question: 'Just Dave, or every painter?', stakes: 'low' }],
}))
vi.mock('@/lib/background', () => ({ later }))
vi.mock('@/lib/activity/log', () => ({ recordVoiceCall }))
vi.mock('@/lib/permissions/resolve', () => ({ permissionLevel: async () => level, refusalMessage: () => 'Not allowed.' }))
vi.mock('@/lib/manual/writer', () => ({ writeManual }))
vi.mock('@/lib/learning/debrief', async (orig) => ({ ...(await orig() as object), debrief }))
vi.mock('@/lib/plans/briefing', () => ({ buildBriefing: async () => ({ cards: 0, groups: [], more_groups: 0 }) }))

// The tool list first: plans.ts loaded before it would meet the list half-built
const { MCP_TOOLS } = await import('@/lib/mcp/tools')
const { callTool, listedSchema, takesOwnerSaid, SERVER_INSTRUCTIONS } = await import('@/lib/mcp/server')
const { passOn, remember } = await import('@/lib/mcp/tools/memory')
const { updateManual } = await import('@/lib/mcp/tools/manual')
const { getBriefing } = await import('@/lib/mcp/tools/plans')
const { assistantTools } = await import('@/lib/ai/assistant')
const { savePage } = await import('@/lib/manual/pages')

const db = () => fakeSupabase(tables) as never
const ctx = () => ({ supabase: db(), tenantId: 't1', userId: 'u1' }) as never
const result = (over: Row = {}) => ({ decision: 'nothing', stakes: 'low', saved: [], dropped: [], noted: null, ask_now: null, later_question: null, pages: [], ...over })

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.manual_pages = []
  tables.manual_page_versions = []
  tables.learning_lessons = []
  vi.clearAllMocks()
  level = 'allowed'
})

describe('pass_on', () => {
  it('passes the owner\'s words, Claude\'s read and the question answered to IRC', async () => {
    sortSaid.mockResolvedValue(result())
    const out = await passOn.run({ said: 'Dave likes it casual', claude_read: 'situation', about: 'Dave', during: 'replying to Dave', question_id: 'q1' }, ctx())
    expect(sortSaid).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ said: 'Dave likes it casual', source: 'pass_on', claudeRead: 'situation', about: 'Dave', during: 'replying to Dave', questionId: 'q1' }))
    expect(out.text).toContain('No need to mention it')
  })

  it('gives the Noted line to say, or the question to ask at a pause', async () => {
    sortSaid.mockResolvedValueOnce(result({ decision: 'situation', noted: 'Noted: casual with Dave.' }))
    expect((await passOn.run({ said: 'Dave likes it casual' }, ctx())).text).toMatch(/^Noted: casual with Dave\.\nSay that in one line/)
    sortSaid.mockResolvedValueOnce(result({ decision: 'big', stakes: 'high', ask_now: { question_id: 'q9', question: 'Has that changed?' } }))
    const ask = await passOn.run({ said: 'We invoice first now' }, ctx())
    expect(ask.text).toContain('ask the owner: "Has that changed?"')
    expect(ask.text).toContain('question_id q9')
    expect(ask.data).toMatchObject({ ask_now: { question_id: 'q9' } })
  })

  it('needs the words, is voice only, and needs the same permission as remember', async () => {
    expect((await passOn.run({ said: ' ' }, ctx())).isError).toBe(true)
    expect(passOn.permission).toBe(remember.permission)
    expect(passOn.voiceOnly).toBe(true)
    const chat = assistantTools().map(t => t.name)
    expect(chat).not.toContain('pass_on')
    expect(chat).toContain('remember')
  })
})

describe('owner_said', () => {
  const sendTool = { name: 'send_thing', title: 'Send thing', description: '', inputSchema: { type: 'object', properties: { job_number: { type: 'string' } }, additionalProperties: false }, annotations: {}, permission: 'mail.send' as const, run: vi.fn(async () => ({ text: 'Sent to Dave.\nmore' })) }

  it('is offered on every tool that changes or sends something, and not on reads or the tools that already carry words', () => {
    const takes = MCP_TOOLS.filter(takesOwnerSaid).map(t => t.name)
    expect(takes).toEqual(expect.arrayContaining(['send_email', 'confirm_action_card', 'approve_quote', 'book_trade_visit']))
    expect(takes).not.toEqual(expect.arrayContaining(['pass_on']))
    for (const name of ['remember', 'update_manual', 'find_job', 'get_briefing', 'read_manual']) expect(takes).not.toContain(name)
    const schema = listedSchema(MCP_TOOLS.find(t => t.name === 'send_email')!) as { properties: Record<string, unknown> }
    expect(schema.properties.owner_said).toBeDefined()
    // The tool's own schema is left alone (the chat doesn't offer it)
    expect((MCP_TOOLS.find(t => t.name === 'send_email')!.inputSchema.properties as Record<string, unknown>).owner_said).toBeUndefined()
  })

  it('is taken off before the tool runs, kept with the activity entry, and sorted after the reply', async () => {
    sortSaid.mockResolvedValue(result())
    await callTool(sendTool, { job_number: 'IRC1068', owner_said: 'No, keep it casual for Dave, he hates formal' }, ctx())
    expect(sendTool.run).toHaveBeenCalledWith({ job_number: 'IRC1068' }, expect.anything())
    expect(recordVoiceCall).toHaveBeenCalledWith(expect.objectContaining({ args: { job_number: 'IRC1068' }, ownerSaid: 'No, keep it casual for Dave, he hates formal' }))
    expect(later).toHaveBeenCalledWith('learning-sort', expect.any(Function), { tenantId: 't1' })
    await vi.waitFor(() => expect(sortSaid).toHaveBeenCalled())
    expect(sortSaid).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ source: 'owner_said', said: 'No, keep it casual for Dave, he hates formal', during: 'Send thing on IRC1068: Sent to Dave.' }))
  })

  it('a plain yes, a refusal, or someone who may not teach IRC: nothing sorted', async () => {
    await callTool(sendTool, { owner_said: 'yes send it' }, ctx())
    expect(later).not.toHaveBeenCalled()
    level = 'blocked'
    await callTool(sendTool, { owner_said: 'No, keep it casual for Dave, he hates formal' }, ctx())
    expect(later).not.toHaveBeenCalled()
    expect(sortSaid).not.toHaveBeenCalled()
  })

  it('the connector instructions say to pass things on and that the manual wins', () => {
    expect(SERVER_INSTRUCTIONS).toContain('pass_on')
    expect(SERVER_INSTRUCTIONS).toContain('owner_said')
    expect(SERVER_INSTRUCTIONS).toContain('overrules your own memory')
    expect(SERVER_INSTRUCTIONS).toContain('update_manual')
  })
})

describe('get_briefing', () => {
  it('brings the questions IRC held, and how the office works for someone who may read the manual', async () => {
    await savePage(db(), 't1', { path: 'standards', title: 'Standards', body: 'Signature requests go the same day.', updatedBy: 'seed', reason: 'First draft' })
    tables.learning_lessons.push({ id: 'l1', tenant_id: 't1', feature: 'office', status: 'active', applies_when: 'Every email', lesson: 'Sign off as the office.', support_count: 3 })
    const out = await getBriefing.run({}, ctx())
    expect(out.text).toContain('Nothing needs you right now.')
    expect(out.text).toContain('Just Dave, or every painter? (question_id q1)')
    expect(out.text).toContain('Signature requests go the same day.')
    expect(out.text).toContain('- Sign off as the office.')
    expect(out.data).toMatchObject({ learning_questions: [{ id: 'q1' }] })
  })

  it('says what is waiting past the office\'s standards, after the cards', async () => {
    tables.jobs = [{ id: 'j1', tenant_id: 't1', job_number: 'IRC1068', insurer: 'Suncorp', phase: 'awaiting_signature' }]
    tables.activity_log = [{ tenant_id: 't1', outcome: 'done', job_id: 'j1', event: 'approve_quote', created_at: new Date(Date.now() - 50 * 3_600_000).toISOString() }]
    const out = await getBriefing.run({}, ctx())
    expect(out.text).toContain('Slipping — waiting past the office\'s standards')
    expect(out.text).toContain('Quote approved → sent for signature: target same day. 1 waiting past it now: IRC1068 (2.1 days).')
  })

  it('leaves the manual and questions out for someone who may not see them', async () => {
    level = 'blocked'
    await savePage(db(), 't1', { path: 'standards', title: 'Standards', body: 'Same day.', updatedBy: 'seed', reason: 'First draft' })
    const out = await getBriefing.run({}, ctx())
    expect(out.text).toBe('Nothing needs you right now.')
  })
})

describe('update_manual', () => {
  it('without a change brings the manual up to date after the reply (or writes the first draft)', async () => {
    const first = await updateManual.run({}, ctx())
    expect(first.text).toContain('first draft')
    expect(later).toHaveBeenCalledWith('manual-write', expect.any(Function), { tenantId: 't1' })
    await vi.waitFor(() => expect(writeManual).toHaveBeenCalledWith(expect.anything(), { tenantId: 't1', by: 'owner' }))
    await savePage(db(), 't1', { path: 'stages/6-repairs', title: 'Repairs', body: 'Painter before plasterer.', updatedBy: 'seed', reason: 'First draft' })
    expect((await updateManual.run({}, ctx())).text).toContain('Bringing the office manual up to date')
  })

  it('with a change takes it as the owner\'s instruction about that page and rewrites it', async () => {
    await savePage(db(), 't1', { path: 'stages/6-repairs', title: 'Repairs', body: 'Painter before plasterer.', updatedBy: 'seed', reason: 'First draft' })
    debrief.mockResolvedValue([{ id: 'l1', lesson: 'Book the plasterer before the painter.', applies_when: 'Repairs', shared: true, tone: 'negative' }])
    const out = await updateManual.run({ page: 'repairs', change: 'That\'s wrong, the plasterer goes before the painter' }, ctx())
    expect(debrief).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ feature: 'office', said: 'That\'s wrong, the plasterer goes before the painter', situation: { kind: 'manual', page: 'stages/6-repairs' }, happened: expect.stringContaining('Painter before plasterer.') }))
    expect(out.text).toContain('Book the plasterer before the painter.')
    expect(out.text).toContain('Rewriting the Repairs page now')
    await vi.waitFor(() => expect(writeManual).toHaveBeenCalled())
  })

  it('nothing taken from it: says so and writes nothing; needs settings.edit', async () => {
    debrief.mockResolvedValue([])
    const out = await updateManual.run({ change: 'hmm' }, ctx())
    expect(out.isError).toBe(true)
    expect(writeManual).not.toHaveBeenCalled()
    expect(updateManual.permission).toBe('settings.edit')
  })
})
