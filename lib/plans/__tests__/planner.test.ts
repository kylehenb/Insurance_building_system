import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// A job's plan (tech spec §26): the AI reads the job, records the steps for
// each thing to do, and the plan owns the job's cards — one card per thing,
// rewritten in place, what's done or covered closed, starred cards only noted.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)

vi.mock('@/lib/mail/sync', () => ({ mailDb: () => db, getMailbox: async () => ({ id: 'mb1' }) }))
vi.mock('@/lib/mcp/tools/jobs', async importOriginal => ({
  ...(await importOriginal<object>()),
  getJobSummary: { run: async () => ({ text: 'IRC1068 — Chadwick St. Electrician booked Mon 7 Dec, plasterer Wed 9 Dec.' }) },
  getJobHistory: { run: async () => ({ text: '3 Dec: Sparky Bros — can\'t make Monday, can do Thu 10 Dec.' }) },
}))
const logError = vi.fn(async () => {})
vi.mock('@/lib/health/errors', () => ({ logError }))
vi.mock('@/lib/actions/steps', () => ({ discardStepDrafts: vi.fn(async () => {}) }))
const aiCalls: Row[] = []
vi.mock('@/lib/health/ai-usage', () => ({ trackAi: async (meta: Row, call: () => Promise<unknown>) => { aiCalls.push(meta); return call() } }))

const { planJob, PLAN_MODEL, PLAN_SMALL_MODEL } = await import('../planner')
const { handToPlan, queueFirstPlans, lookAtJob, planNow, redoJobCard, runJobPlans, checkNextMoves, nextAfterCard, afterCardText } = await import('../run')

const AT = new Date('2026-12-04T01:00:00Z')

const sendEmail = {
  name: 'send_email', title: 'Send email', description: 'Send an email',
  inputSchema: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' }, body: { type: 'string' } } },
  annotations: { readOnlyHint: false }, run: vi.fn(async () => ({ text: 'sent' })),
}
const findJob = {
  name: 'find_job', title: 'Find job', description: 'Find a job',
  inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true }, run: vi.fn(async () => ({ text: 'IRC1068' })),
}
const TOOLS = [sendEmail, findJob] as never

const FINISH = (extra: Row = {}) => ({
  summary: 'Electrician moved Mon to Thu; plasterer has to follow.',
  health: 'friction',
  ball_with: 'IRC — tell the plasterer',
  dates: [{ what: 'Electrician rough-in', who: 'Sparky Bros', when: '2026-12-10', firmness: 'offered', homeowner_knows: 'unsure' }],
  card: { title: 'Move the plasterer to Fri 11 Dec', brief: 'Sparky can\'t do Monday.', breaks_at: '2026-12-05', who: 'Wall Co' },
  existing: [
    { card_id: 'old-email', verdict: 'covered', reason: 'Same email' },
    { card_id: 'todo', verdict: 'done', reason: 'Rang already' },
  ],
  next_look_at: '2026-12-08',
  next_look_why: 'Check the plasterer confirmed',
  ...extra,
})

const email = (id: string, to: string) => ({ type: 'tool_use', id, name: 'send_email', input: { to, subject: 'IRC1068 — new date', body: 'Can you do Fri 11 Dec?' } })

/** A model answering in turn: each reply is the content of one response */
function client(...replies: Row[][]) {
  const queue = [...replies]
  const create = vi.fn(async () => ({ stop_reason: 'tool_use', content: queue.shift() ?? [] }))
  return { beta: { messages: { create } }, create } as unknown as { beta: never; create: typeof create }
}
const sorted = (size: string) => [{ type: 'tool_use', id: 's', name: 'sort_change', input: { size, why: `It's ${size}` } }]
const finish = (extra: Row = {}) => [{ type: 'tool_use', id: 'f', name: 'finish_plan', input: FINISH(extra) }]
/** Looks something up, records two emails, then finishes */
const planning = (extra: Row = {}) => [
  [{ type: 'tool_use', id: 'a', name: 'find_job', input: {} }],
  [email('b', 'wall@co.au'), email('c', 'home@owner.au')],
  finish(extra),
]
const request = (c: { create: unknown }, i: number) => (c.create as { mock: { calls: unknown[][] } }).mock.calls[i][0] as { model: string; max_tokens: number; tool_choice: unknown; messages: { content: string }[] }
const model = (c: { create: unknown }, i: number) => request(c, i).model

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  aiCalls.length = 0
  logError.mockClear()
  tables.jobs = [
    { id: 'j1', tenant_id: 't1', job_number: 'IRC1068', insurer: 'Castle', plan: null, plan_due_at: null, planned_at: null },
    { id: 'm1', tenant_id: 't1', job_number: 'J77', insurer: 'Midcity', plan: null },
  ]
  tables.users = [{ id: 'u1', tenant_id: 't1', role: 'admin', name: 'Kyle', created_at: '2026-01-01T00:00:00Z' }]
  tables.automation_config = [{ tenant_id: 't1', key: 'job_plans', value: 'on' }]
  tables.action_queue = [
    { id: 'old-email', tenant_id: 't1', job_id: 'j1', source: 'email', source_ref: 'th1', status: 'pending', title: 'Reply to Sparky Bros', description: null, steps: [], starred_by: null, follow_up: null, created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z' },
    { id: 'todo', tenant_id: 't1', job_id: 'j1', source: 'followup', source_ref: null, status: 'pending', title: 'Ring Sparky', description: 'From Kyle', steps: [], starred_by: null, follow_up: { kind: 'todo', note: 'Ring Sparky' }, created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z' },
  ]
})

const jobCards = () => tables.action_queue.filter(r => r.source === 'plan' && ['pending', 'failed'].includes(r.status as string))

describe('planning a job', () => {
  it('writes the job\'s one card with every step, closes what it covers, notes the office\'s own, and keeps the plan', async () => {
    const c = client(...planning())
    const out = await planJob(db as never, 't1', 'j1', { client: c, at: AT, signals: [{ at: AT.toISOString(), kind: 'email_in', text: 'Sparky Bros: can\'t make Monday' }], tools: TOOLS })
    expect(out).toMatchObject({ job: 'IRC1068', made: true, model: PLAN_MODEL, applied: { card: 'made', closed: 2, noted: 0 } })
    expect(aiCalls).toHaveLength(3)
    expect(aiCalls[0]).toMatchObject({ feature: 'job-plan', tenantId: 't1', jobId: 'j1', model: PLAN_MODEL })
    // Read-only tools run; action tools are only recorded
    expect(findJob.run).toHaveBeenCalled()
    expect(sendEmail.run).not.toHaveBeenCalled()
    const request = (c.create.mock.calls[0] as unknown as [{ messages: { content: string }[]; tool_choice: unknown }])[0]
    expect(request.tool_choice).toEqual({ type: 'auto' })
    expect(request.messages[0].content).toContain('can\'t make Monday')

    expect(jobCards()).toHaveLength(1)
    expect(jobCards()[0]).toMatchObject({ source_ref: 'j1:job', rule_key: 'job_plan', job_id: 'j1', breaks_at: '2026-12-05T00:00:00.000Z', priority: 90, category: 'other' })
    expect((jobCards()[0].steps as Row[]).map(s => (s.args as Row).to)).toEqual(['wall@co.au', 'home@owner.au'])
    expect(tables.action_queue.find(r => r.id === 'old-email')).toMatchObject({ status: 'no_action', outcome: 'Same as another card: "Move the plasterer to Fri 11 Dec"' })
    // The office's own to-do is closed when the plan finds it done, as any card is (§26.4)
    expect(tables.action_queue.find(r => r.id === 'todo')).toMatchObject({ status: 'done', outcome: 'Looks done: Rang already' })
    expect(tables.jobs[0]).toMatchObject({ plan_due_at: '2026-12-08T00:00:00.000Z', review_note: 'Electrician moved Mon to Thu; plasterer has to follow.', plan: { health: 'friction' } })
  })

  it('rewrites the same card next time, keeping the steps it says are still right', async () => {
    // Starred: the office's now, so only noted — and only once
    tables.action_queue.find(r => r.id === 'todo')!.starred_by = 'u1'
    await planJob(db as never, 't1', 'j1', { client: client(...planning()), at: AT, tools: TOOLS })
    const [keep] = jobCards()[0].steps as Row[]
    const c = client([email('x', 'insurer@castle.au')], finish({ keep_steps: [keep.id] }))
    const out = await planJob(db as never, 't1', 'j1', { client: c, at: AT, tools: TOOLS, size: 'small' })
    expect(out).toMatchObject({ model: PLAN_SMALL_MODEL, applied: { card: 'rewritten' } })
    expect(model(c, 0)).toBe(PLAN_SMALL_MODEL)
    expect(jobCards()).toHaveLength(1)
    expect((jobCards()[0].steps as Row[]).map(s => [s.id === keep.id, (s.args as Row).to])).toEqual([[true, 'wall@co.au'], [false, 'insurer@castle.au']])
    expect((tables.action_queue.find(r => r.id === 'todo')!.description as string).match(/IRC's plan/g)).toHaveLength(1)
  })

  it('takes the job\'s card away when there\'s nothing to do', async () => {
    await planJob(db as never, 't1', 'j1', { client: client(...planning()), at: AT, tools: TOOLS })
    const out = await planJob(db as never, 't1', 'j1', { client: client(finish({ card: undefined, existing: [], waiting: [{ who: 'Wall Co', what: 'a start date', by: '2026-12-07', about: 'other' }] })), at: AT, tools: TOOLS })
    expect(out.applied?.card).toBe('closed')
    expect(jobCards()).toHaveLength(0)
    // Their move: looked at again the day it's due, before the plan's own day
    expect(tables.jobs[0]).toMatchObject({ plan_due_at: '2026-12-07T00:00:00.000Z', plan: { turn: 'theirs', ball_with: 'Waiting on Wall Co: a start date, by Mon, 7 Dec' } })
  })

  it('leaves Midcity\'s jobs alone', async () => {
    const c = client()
    expect(await planJob(db as never, 't1', 'm1', { client: c, at: AT })).toMatchObject({ made: false })
    expect(c.create).not.toHaveBeenCalled()
  })

  it('logs a failure and looks again in an hour', async () => {
    const create = vi.fn(async () => { throw new Error('overloaded') })
    const out = await planJob(db as never, 't1', 'j1', { client: { beta: { messages: { create } } } as never, at: AT, tools: TOOLS })
    expect(out.error).toBe('overloaded')
    expect(logError).toHaveBeenCalled()
    expect(tables.jobs[0].plan_due_at).toBe('2026-12-04T02:00:00.000Z')
  })
})

describe('the first look', () => {
  const planned = () => { tables.jobs[0].plan = { summary: 'Painter Tue', health: 'calm', dates: [], made_at: '2026-12-01T00:00:00Z', turn: 'ours', next_look_at: '', model: 'm' } }
  const signals = [{ at: AT.toISOString(), kind: 'email_in', text: 'Wall Co: Thanks!' }]

  it('gives a job\'s first plan the full look, with no first look', async () => {
    const c = client(finish())
    const out = await lookAtJob(db as never, 't1', 'j1', { client: c, at: AT, signals })
    expect(out).toMatchObject({ size: 'big', made: true })
    expect(model(c, 0)).toBe(PLAN_MODEL)
  })

  it('leaves the card alone when nothing changed', async () => {
    planned()
    tables.communications = [{ tenant_id: 't1', job_id: 'j1', type: 'email', direction: 'inbound', contact_name: 'Wall Co', subject: 'Re: Fri', body_text: 'Thanks!', created_at: '2026-12-03T00:00:00Z' }]
    const c = client(sorted('none'))
    const out = await lookAtJob(db as never, 't1', 'j1', { client: c, at: AT, signals })
    expect(out).toMatchObject({ size: 'none', made: false })
    expect(c.create).toHaveBeenCalledTimes(1)
    expect(aiCalls[0]).toMatchObject({ feature: 'job-plan-triage', model: 'claude-haiku-5-5' })
    expect(request(c, 0).messages[0].content).toContain('Thanks!')
  })

  it('writes a small change on the cheap model and a big one on the stronger', async () => {
    planned()
    const small = client(sorted('small'), finish())
    expect(await lookAtJob(db as never, 't1', 'j1', { client: small, at: AT, signals })).toMatchObject({ size: 'small', model: PLAN_SMALL_MODEL })
    const big = client(sorted('big'), finish())
    expect(await lookAtJob(db as never, 't1', 'j1', { client: big, at: AT, signals })).toMatchObject({ size: 'big', model: PLAN_MODEL })
  })

  it('asks once more, for the answer alone, when thinking left none', async () => {
    planned()
    const c = client([{ type: 'thinking', thinking: '', signature: 's' }], sorted('none'))
    expect(await lookAtJob(db as never, 't1', 'j1', { client: c, at: AT, signals })).toMatchObject({ size: 'none', made: false })
    expect(request(c, 0)).toMatchObject({ tool_choice: { type: 'auto' }, max_tokens: 4000 })
    expect(request(c, 1)).toMatchObject({ tool_choice: { type: 'tool', name: 'sort_change' } })
    expect(logError).not.toHaveBeenCalled()
  })

  it('takes the full look when the first look can\'t be read', async () => {
    planned()
    const c = client([{ type: 'text', text: 'hmm' }], [{ type: 'text', text: 'hmm' }], finish())
    expect(await lookAtJob(db as never, 't1', 'j1', { client: c, at: AT, signals })).toMatchObject({ size: 'big' })
    expect(logError).toHaveBeenCalled()
  })
})

describe('planning from the chat', () => {
  it('takes what was waiting, adds what was just done, and gives back the job\'s card', async () => {
    tables.job_plan_signals = [{ job_id: 'j1', tenant_id: 't1', signals: [{ at: AT.toISOString(), kind: 'email_in', text: 'Sparky: Thu instead' }] }]
    const c = client(finish())
    const out = await planNow(db as never, 't1', 'j1', { client: c, at: AT, did: 'The office said yes to "Reply to Sparky"' })
    expect(out?.card).toMatchObject({ title: 'Move the plasterer to Fri 11 Dec' })
    expect(tables.job_plan_signals).toEqual([])
    const prompt = request(c, 0).messages[0].content
    expect(prompt).toContain('Sparky: Thu instead')
    expect(prompt).toContain('said yes to "Reply to Sparky"')
  })

  it('does nothing with job cards off', async () => {
    tables.automation_config = []
    const c = client()
    expect(await planNow(db as never, 't1', 'j1', { client: c, at: AT })).toBeNull()
    expect(c.create).not.toHaveBeenCalled()
  })
})

describe('steps that need an earlier one done first, and what\'s next', () => {
  it('records a "Then:" step after the step it waits for', async () => {
    const approve = { type: 'tool_use', id: 'q', name: 'send_email', input: { to: 'insurer@castle.au', subject: 'Approved', body: 'Thanks' } }
    const then = { type: 'tool_use', id: 't', name: 'then_step', input: { what: 'Send the work orders to the trades' } }
    await planJob(db as never, 't1', 'j1', { client: client([approve, then], finish()), at: AT, tools: TOOLS })
    const steps = jobCards()[0].steps as Row[]
    expect(steps.map(s => [s.tool, s.summary])).toEqual([['send_email', expect.any(String)], ['then', 'Then: Send the work orders to the trades']])
    expect(steps[1].args).toEqual({ what: 'Send the work orders to the trades' })
  })

  it('looks at the job straight after a card is done, asking for the then-steps said yes to', async () => {
    const done = { title: 'Approve the quote', job_id: 'j1', steps: [
      { id: 'a', tool: 'approve_quote', summary: 'Approve quote — IRC1068-Q01', status: 'done', args: {} },
      { id: 'b', tool: 'then', summary: 'Then: Send the work orders to the trades', status: 'done', args: { what: 'Send the work orders to the trades' } },
    ] } as never
    const c = client(finish())
    const out = await nextAfterCard(db as never, 't1', done, 'done', { client: c, at: AT })
    expect(out?.card).toMatchObject({ title: 'Move the plasterer to Fri 11 Dec' })
    // The full look, not the cheap first one that could say nothing changed
    expect(c.create).toHaveBeenCalledTimes(1)
    const prompt = request(c, 0).messages[0].content
    expect(prompt).toContain('said yes to "Approve the quote": Approve quote — IRC1068-Q01')
    expect(prompt).toContain('record these as steps on the job\'s card, ready to check: Send the work orders to the trades')
  })

  it('says a cleared card is dealt with, and not to put it back', () => {
    expect(afterCardText({ title: 'Chase the plumber', steps: [] } as never, 'cleared', 'not needed')).toContain('cleared the card "Chase the plumber" (not needed)')
    expect(afterCardText({ title: 'Chase the plumber', steps: [] } as never, 'cleared')).toContain('Don\'t put it back unless something new needs it')
  })

  it('does nothing for a card not on a job', async () => {
    expect(await nextAfterCard(db as never, 't1', { title: 'x', job_id: null, steps: [] } as never, 'done')).toBeNull()
  })
})

describe('the owner\'s words on the job\'s card (Tell IRC, Re-suggest)', () => {
  const made = async () => {
    await planJob(db as never, 't1', 'j1', { client: client(...planning()), at: AT, tools: TOOLS })
    return jobCards()[0]
  }

  it('redoes the whole card as they say, as a big change, even when starred', async () => {
    const card = await made()
    card.starred_by = 'u1'
    tables.job_plan_signals = [{ job_id: 'j1', tenant_id: 't1', signals: [{ at: AT.toISOString(), kind: 'email_in', text: 'Sparky: Thu instead' }] }]
    const c = client([email('x', 'insurer@castle.au')], finish({ card: { title: 'Tell Castle first', brief: 'Castle wants to know before trades move.' } }))
    const out = await redoJobCard(db as never, 't1', 'j1', { said: 'Tell the insurer before we move anyone', client: c, at: AT })
    expect(out).toMatchObject({ made: true, model: PLAN_MODEL, applied: { card: 'rewritten' } })
    const prompt = request(c, 0).messages[0].content
    expect(prompt).toContain('DO WHAT THEY ASK')
    expect(prompt).toContain('Tell the insurer before we move anyone')
    expect(prompt).toContain('Sparky: Thu instead')
    expect(tables.job_plan_signals).toEqual([])
    // Same card, its steps redone (nothing kept)
    expect(jobCards()).toHaveLength(1)
    expect(jobCards()[0]).toMatchObject({ id: card.id, title: 'Tell Castle first' })
    expect((jobCards()[0].steps as Row[]).map(s => (s.args as Row).to)).toEqual(['insurer@castle.au'])
  })

  it('changes only the step asked about, in its place, keeping the rest and the card', async () => {
    const card = await made()
    const [first, second] = card.steps as Row[]
    // The planner gives no card back and keeps nothing: the other step and the card stay all the same
    const c = client([email('x', 'strata@manager.au')], finish({ card: undefined, existing: [] }))
    const out = await redoJobCard(db as never, 't1', 'j1', { said: 'Send it to the strata manager', step: { id: first.id as string, summary: first.summary as string }, client: c, at: AT })
    expect(out.applied?.card).toBe('rewritten')
    expect(request(c, 0).messages[0].content).toContain(`only the step "${first.summary}"`)
    const steps = jobCards()[0].steps as Row[]
    expect(steps.map(s => (s.args as Row).to)).toEqual(['strata@manager.au', 'home@owner.au'])
    expect(steps[1].id).toBe(second.id)
    expect(jobCards()[0].title).toBe('Move the plasterer to Fri 11 Dec')
  })
})

describe('handing cards to the plan', () => {
  const emailCard = (extra: Row = {}) => ({ id: 'q1', tenant_id: 't1', job_id: null, source: 'email', source_ref: 'th9', status: 'queued', steps: [], starred_by: null, follow_up: null, title: '', ...extra }) as never

  beforeEach(() => {
    tables.action_queue = [{ id: 'q1', status: 'queued' }]
    tables.communications = [{ tenant_id: 't1', thread_id: 'th9', job_id: 'j1', contact_name: 'Sparky Bros', subject: 'Monday', created_at: AT.toISOString() }]
    tables['rpc:add_job_plan_signal'] = []
  })

  it('sends an email on a job to the plan instead of making a card', async () => {
    expect(await handToPlan(db as never, emailCard())).toBe(true)
    expect(tables.action_queue[0]).toMatchObject({ status: 'no_action', outcome: 'In the job plan', job_id: 'j1' })
  })

  it('still makes a card for an email not on a job, a starred one, or with plans off', async () => {
    expect(await handToPlan(db as never, emailCard({ source_ref: 'other' }))).toBe(false)
    expect(await handToPlan(db as never, emailCard({ starred_by: 'u1' }))).toBe(false)
    tables.automation_config = [{ tenant_id: 't1', key: 'job_plans', value: 'off' }]
    expect(await handToPlan(db as never, emailCard())).toBe(false)
    expect(tables.action_queue[0].status).toBe('queued')
  })

  it('sends a due wait on a job to the plan, and takes the office\'s own to-do into the job\'s card', async () => {
    const wait = { id: 'q1', tenant_id: 't1', job_id: 'j1', source: 'followup', status: 'queued', steps: [], starred_by: null, title: 'Chase', follow_up: { kind: 'waiting_on', note: 'n', waiting: { name: 'Wall Co', asked: 'a date', sent_at: '2026-12-01T00:00:00Z' } } }
    expect(await handToPlan(db as never, wait as never)).toBe(true)
    expect(tables.action_queue[0]).toMatchObject({ status: 'no_action', outcome: 'In the job plan' })
    // The office's own: stays open, shown on the job's card, until the plan works it in or finds it done
    tables.action_queue[0] = { id: 'q1', status: 'queued' }
    tables['rpc:add_job_plan_signal'] = []
    const todo = { ...wait, title: 'Ring Sparky about Thursday', follow_up: { kind: 'todo', note: 'Ring Sparky about Thursday', todo: { mode: 'remind' } } }
    expect(await handToPlan(db as never, todo as never)).toBe(true)
    expect(tables.action_queue[0]).toMatchObject({ status: 'pending', follow_up: { kind: 'todo', in_job_card: true } })
    expect(tables.action_queue[0].outcome).toBeUndefined()
    // A reminder (Later) the same; one not on a job, or starred, stays a card of its own
    tables.action_queue[0] = { id: 'q1', status: 'queued' }
    expect(await handToPlan(db as never, { ...wait, follow_up: { note: 'Back to this' } } as never)).toBe(true)
    expect(tables.action_queue[0]).toMatchObject({ status: 'pending', follow_up: { in_job_card: true } })
    tables.action_queue[0] = { id: 'q1', status: 'queued' }
    expect(await handToPlan(db as never, { ...todo, job_id: null } as never)).toBe(false)
    expect(await handToPlan(db as never, { ...todo, starred_by: 'u1' } as never)).toBe(false)
    expect(tables.action_queue[0].status).toBe('queued')
  })

  it('sets another look when a planned one changes nothing, and none for a finished job', async () => {
    const due = AT.toISOString()
    const plan = { summary: 'Waiting on the painter', made_at: '2026-12-01T00:00:00Z', health: 'calm', dates: [], turn: 'ours' }
    Object.assign(tables.jobs[0], { plan, plan_due_at: due, phase: 'in_repair' })
    tables.job_plan_signals = []
    const c = client(sorted('none'))
    expect(await runJobPlans({ db: db as never, client: c as never, at: AT })).toMatchObject([{ made: false, size: 'none' }])
    expect(tables.jobs[0].plan_due_at).toBe(new Date(AT.getTime() + 7 * 86_400_000).toISOString())
    // Finished: its date is dropped, with no AI
    Object.assign(tables.jobs[0], { plan_due_at: due, phase: 'finished' })
    const quiet = client(sorted('none'))
    expect(await runJobPlans({ db: db as never, client: quiet as never, at: AT })).toEqual([])
    expect(tables.jobs[0].plan_due_at).toBeNull()
    expect(quiet.create).not.toHaveBeenCalled()
  })

  it('makes it our move once someone\'s day has passed: the full look, with no first look to say nothing changed', async () => {
    const plan = { summary: 'Waiting on the painter', made_at: '2026-12-01T00:00:00Z', health: 'calm', dates: [], turn: 'theirs', waiting: [{ who: 'Pearl', what: 'a start date', by: AT.toISOString() }] }
    Object.assign(tables.jobs[0], { plan, plan_due_at: AT.toISOString(), phase: 'in_repair' })
    tables.job_plan_signals = []
    const c = client(finish({ existing: [] }))
    expect(await runJobPlans({ db: db as never, client: c as never, at: AT })).toMatchObject([{ made: true, size: 'big' }])
    expect(aiCalls.map(a => a.feature)).toEqual(['job-plan'])
    expect(request(c, 0).messages[0].content).toContain('Nothing from Pearl (a start date, due 2026-12-04): our move now')
    expect(tables.jobs[0].plan).toMatchObject({ turn: 'ours' })
  })

  it('asks again when the plan leaves a job with no next move, and looks tomorrow if it still can\'t say', async () => {
    Object.assign(tables.jobs[0], { phase: 'in_repair', phase_step: 'book_trades' })
    tables.action_queue = []
    const nothing = () => finish({ card: undefined, existing: [] })
    const c = client(nothing(), nothing())
    expect(await planJob(db as never, 't1', 'j1', { client: c, at: AT, tools: TOOLS })).toMatchObject({ made: true })
    expect(c.create).toHaveBeenCalledTimes(2)
    expect(tables.jobs[0]).toMatchObject({ plan_due_at: '2026-12-05T01:00:00.000Z', plan: { turn: 'ours' } })
    // Waiting on the insurer's decision can sit: parked, no date
    Object.assign(tables.jobs[0], { phase: 'awaiting_decision', phase_step: 'waiting_on_insurer' })
    await planJob(db as never, 't1', 'j1', { client: client(nothing()), at: AT, tools: TOOLS })
    expect(tables.jobs[0]).toMatchObject({ plan_due_at: null, plan: { turn: 'parked', parked_for: 'quote_decision' } })
  })

  it('checks each morning that no open job is without a next move', async () => {
    const plan = { summary: 's', made_at: '2026-12-01T00:00:00Z' }
    const row = (id: string, extra: Row): Row => ({ id, tenant_id: 't1', plan: null, plan_due_at: null, phase: 'in_repair', phase_step: 'book_trades', phase_since: '2026-11-01', ...extra })
    tables.jobs = [
      row('lost', { plan }),
      row('moved-on', { plan: { ...plan, turn: 'parked', parked_for: 'quote_decision' } }), // approved since
      row('parked', { plan: { ...plan, turn: 'parked' }, phase: 'awaiting_decision' }),
      row('undecided', { phase: 'awaiting_decision' }),
      row('finished', { plan, phase: 'finished' }),
      row('hold', { plan, override_stage: 'on_hold' }),
      ...Array.from({ length: 7 }, (_, i) => row(`new${i}`, { phase_since: `2026-10-0${i + 1}` })),
    ]
    expect(await checkNextMoves(db as never, 't1', AT)).toEqual({ lost: 2, first: 5 })
    expect(tables.jobs.filter(j => j.plan_due_at).map(j => j.id)).toEqual(['lost', 'moved-on', 'new0', 'new1', 'new2', 'new3', 'new4'])
  })

  it('queues a first plan only for jobs that have none', async () => {
    tables.jobs[0].planned_at = '2026-12-01T00:00:00Z'
    expect(await queueFirstPlans(db as never, ['j1', 'm1'], AT)).toBe(1)
    expect(tables.jobs[1].plan_due_at).toBe(AT.toISOString())
  })
})
