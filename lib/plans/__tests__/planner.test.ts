import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// A job's plan (tech spec §26): the AI reads the job, records the steps for
// each thing to do, and the plan owns the job's cards — one card per thing,
// rewritten in place, what's done or covered closed, the office's own kept.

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

const { planJob } = await import('../planner')
const { handToPlan, queueFirstPlans } = await import('../run')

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

const FINISH = {
  summary: 'Electrician moved Mon to Thu; plasterer has to follow.',
  health: 'friction',
  ball_with: 'IRC — tell the plasterer',
  dates: [{ what: 'Electrician rough-in', who: 'Sparky Bros', when: '2026-12-10', firmness: 'offered', homeowner_knows: 'unsure' }],
  items: [{ key: 'move-plasterer', title: 'Move the plasterer to Fri 11 Dec', brief: 'Sparky can\'t do Monday.', lane: 'decide', breaks_at: '2026-12-05', who: 'Wall Co' }],
  existing: [
    { card_id: 'old-email', verdict: 'covered', reason: 'Same email', covered_by: 'move-plasterer' },
    { card_id: 'todo', verdict: 'done', reason: 'Rang already' },
  ],
  next_look_at: '2026-12-08',
  next_look_why: 'Check the plasterer confirmed',
}

/** A model that looks something up, records a step, then finishes */
function client() {
  const replies = [
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'a', name: 'find_job', input: {} }] },
    { stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: 'b', name: 'send_email', input: { for_item: 'move-plasterer', to: 'wall@co.au', subject: 'IRC1068 — new date', body: 'Can you do Fri 11 Dec?' } },
      { type: 'tool_use', id: 'c', name: 'send_email', input: { to: 'x@y', subject: 's', body: 'b' } },
    ] },
    { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'd', name: 'finish_plan', input: FINISH }] },
  ]
  const create = vi.fn(async () => replies.shift())
  return { beta: { messages: { create } }, create } as unknown as { beta: never; create: typeof create }
}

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

describe('planning a job', () => {
  it('records steps on their card, closes what\'s covered, notes the office\'s own, and keeps the plan', async () => {
    const c = client()
    const out = await planJob(db as never, 't1', 'j1', { client: c, at: AT, signals: [{ at: AT.toISOString(), kind: 'email_in', text: 'Sparky Bros: can\'t make Monday' }], tools: [sendEmail, findJob] as never })
    expect(out).toMatchObject({ job: 'IRC1068', made: true, applied: { made: 1, closed: 1, noted: 1 } })
    expect(aiCalls).toHaveLength(3)
    expect(aiCalls[0]).toMatchObject({ feature: 'job-plan', tenantId: 't1', jobId: 'j1' })
    // Read-only tools run; action tools are only recorded
    expect(findJob.run).toHaveBeenCalled()
    expect(sendEmail.run).not.toHaveBeenCalled()
    const request = (c.create.mock.calls[0] as unknown as [{ messages: { content: string }[]; tool_choice: unknown }])[0]
    expect(request.tool_choice).toEqual({ type: 'auto' })
    expect(request.messages[0].content).toContain('can\'t make Monday')

    const made = tables.action_queue.find(r => r.source === 'plan')!
    expect(made).toMatchObject({ source_ref: 'j1:move-plasterer', rule_key: 'job_plan', status: 'pending', job_id: 'j1', breaks_at: '2026-12-05T00:00:00.000Z', priority: 90 })
    // The step without for_item was refused, not guessed onto a card
    expect((made.steps as Row[]).map(s => s.tool)).toEqual(['send_email'])
    expect((made.steps as Row[])[0].args).not.toHaveProperty('for_item')
    expect(tables.action_queue.find(r => r.id === 'old-email')).toMatchObject({ status: 'no_action', outcome: 'Same as another card: "Move the plasterer to Fri 11 Dec"' })
    const todo = tables.action_queue.find(r => r.id === 'todo')!
    expect(todo.status).toBe('pending')
    expect(todo.description).toBe('IRC\'s plan thinks this may be done: Rang already\n\nFrom Kyle')
    expect(tables.jobs[0]).toMatchObject({ plan_due_at: '2026-12-08T00:00:00.000Z', review_note: FINISH.summary, plan: { health: 'friction' } })
  })

  it('rewrites the same card next time rather than making a second, and doesn\'t repeat a note', async () => {
    await planJob(db as never, 't1', 'j1', { client: client(), at: AT, tools: [sendEmail, findJob] as never })
    const out = await planJob(db as never, 't1', 'j1', { client: client(), at: AT, tools: [sendEmail, findJob] as never })
    expect(out.applied).toMatchObject({ made: 0, rewritten: 1 })
    expect(tables.action_queue.filter(r => r.source === 'plan')).toHaveLength(1)
    expect((tables.action_queue.find(r => r.id === 'todo')!.description as string).match(/IRC's plan/g)).toHaveLength(1)
  })

  it('leaves Midcity\'s jobs alone', async () => {
    const c = client()
    expect(await planJob(db as never, 't1', 'm1', { client: c, at: AT })).toMatchObject({ made: false })
    expect(c.create).not.toHaveBeenCalled()
  })

  it('logs a failure and looks again in an hour', async () => {
    const create = vi.fn(async () => { throw new Error('overloaded') })
    const out = await planJob(db as never, 't1', 'j1', { client: { beta: { messages: { create } } } as never, at: AT, tools: [sendEmail] as never })
    expect(out.error).toBe('overloaded')
    expect(logError).toHaveBeenCalled()
    expect(tables.jobs[0].plan_due_at).toBe('2026-12-04T02:00:00.000Z')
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

  it('sends a due wait on a job to the plan, but not the office\'s own to-do', async () => {
    const wait = { id: 'q1', tenant_id: 't1', job_id: 'j1', source: 'followup', status: 'queued', steps: [], starred_by: null, title: 'Chase', follow_up: { kind: 'waiting_on', note: 'n', waiting: { name: 'Wall Co', asked: 'a date', sent_at: '2026-12-01T00:00:00Z' } } }
    expect(await handToPlan(db as never, wait as never)).toBe(true)
    tables.action_queue[0].status = 'queued'
    expect(await handToPlan(db as never, { ...wait, follow_up: { kind: 'todo', note: 'Ring' } } as never)).toBe(false)
  })

  it('queues a first plan only for jobs that have none', async () => {
    tables.jobs[0].planned_at = '2026-12-01T00:00:00Z'
    expect(await queueFirstPlans(db as never, ['j1', 'm1'], AT)).toBe(1)
    expect(tables.jobs[1].plan_due_at).toBe(AT.toISOString())
  })
})
