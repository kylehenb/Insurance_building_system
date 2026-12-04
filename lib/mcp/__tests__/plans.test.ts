import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'

// Job plans by voice (tech spec §26): the briefing, a job's plan, and asking IRC to look at a job again.

const tables: Record<string, Row[]> = {}
vi.mock('@/lib/mcp/tools/excess', () => ({
  isToolResult: (v: unknown) => !!v && typeof v === 'object' && 'text' in v,
  jobFromArgs: async (args: Row) => (args.job_number === 'IRC1068' ? { id: 'j1', job_number: 'IRC1068' } : { text: 'No job found.', isError: true }),
}))

const planNow = vi.fn(async (_db: unknown, _t: string, jobId: string): Promise<unknown> => {
  tables.job_plan_signals = []
  return { result: { jobId, job: 'IRC1068', made: true, size: 'big' }, card: { id: 'c9', title: 'Tell the homeowner Thursday', description: 'Sparky moved to Thu.', steps: [{ id: 's1', summary: 'Email Wendy about Thu' }] } }
})
vi.mock('@/lib/plans/run', () => ({ planNow }))

const { getBriefing, getJobPlan, planJobTool, nextOnJob } = await import('../tools/plans')
const ctx = () => ({ supabase: fakeSupabase(tables) as never, tenantId: 't1', userId: 'u1' })

const PLAN = { summary: 'Electrician moved to Thu', health: 'friction', health_why: null, ball_with: 'IRC', dates: [], next_look_at: '2099-12-08T00:00:00Z', next_look_why: 'Check the plasterer confirmed', made_at: '2099-12-04T00:00:00Z', model: 'm' }

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.jobs = [{ id: 'j1', tenant_id: 't1', job_number: 'IRC1068', property_address: '5 Chadwick St', plan: PLAN, planned_at: '2099-12-04T00:00:00Z', plan_due_at: null }]
  tables.automation_config = [{ tenant_id: 't1', key: 'job_plans', value: 'on' }]
  tables.action_queue = [
    { id: 'c1', tenant_id: 't1', job_id: 'j1', source: 'plan', status: 'pending', title: 'Move the plasterer to Fri', description: 'Sparky can\'t do Monday.', category: 'other', priority: 90, breaks_at: '2000-01-01T00:00:00Z', created_at: '2099-12-04T00:00:00Z', updated_at: '2099-12-04T00:00:00Z', steps: [{ id: 's1', tool: 'send_email', summary: 'Email Wall Co about Fri 11 Dec', args: {} }] },
    { id: 'c2', tenant_id: 't1', job_id: null, source: 'email', status: 'pending', title: 'New order from Castle', description: null, category: 'other', priority: 50, breaks_at: null, created_at: '2099-12-04T00:00:00Z', updated_at: '2099-12-04T00:00:00Z', steps: [] },
    { id: 'c3', tenant_id: 't1', job_id: 'j1', source: 'plan', status: 'done', title: 'Old', steps: [] },
  ]
})

describe('get_briefing', () => {
  it('brings the first job up to date before reading it, when news has landed since', async () => {
    tables.job_plan_signals = [{ job_id: 'j1', tenant_id: 't1' }]
    planNow.mockClear()
    await getBriefing.run({}, ctx() as never)
    expect(planNow).toHaveBeenCalledTimes(1)
    planNow.mockClear()
    await getBriefing.run({}, ctx() as never)
    expect(planNow).not.toHaveBeenCalled()
  })

  it('goes job by job, soonest to break first, with each card\'s package', async () => {
    const out = await getBriefing.run({}, ctx() as never)
    expect(out.text).toMatch(/^2 cards on the list/)
    expect(out.text).toContain('1. IRC1068, 5 Chadwick St (some friction) — Electrician moved to Thu')
    expect(out.text).toContain('[now] Move the plasterer to Fri. Sparky can\'t do Monday. Suggested: Email Wall Co about Fri 11 Dec. (card c1)')
    expect(out.text).toContain('2. Not on a job')
    expect(out.text).not.toContain('Old')
  })

  it('says when nothing needs the owner', async () => {
    tables.action_queue = []
    expect((await getBriefing.run({ jobs: 2 }, ctx() as never)).text).toBe('Nothing needs you right now.')
  })
})

describe('get_job_plan', () => {
  it('reads the plan', async () => {
    const out = await getJobPlan.run({ job_number: 'IRC1068' }, ctx() as never)
    expect(out.text).toContain('IRC1068')
    expect(out.text).toContain('Next look: Check the plasterer confirmed')
  })

  it('says when there isn\'t one', async () => {
    tables.jobs[0].plan = null
    expect((await getJobPlan.run({ job_number: 'IRC1068' }, ctx() as never)).text).toContain('no plan yet')
    tables.automation_config = []
    expect((await getJobPlan.run({ job_number: 'IRC1068' }, ctx() as never)).text).toContain('Job plans are off')
  })
})

describe('plan_job', () => {
  it('looks at the job now and says what\'s next', async () => {
    planNow.mockClear()
    const out = await planJobTool.run({ job_number: 'IRC1068' }, ctx() as never)
    expect(planNow).toHaveBeenCalledWith(expect.anything(), 't1', 'j1', { size: 'big' })
    expect(out.text).toBe('Next on IRC1068: Tell the homeowner Thursday. Sparky moved to Thu. Suggested: Email Wendy about Thu. Do all that? (card c9)')
  })

  it('refuses with job cards off, and needs actions.review', async () => {
    tables.automation_config = []
    planNow.mockClear()
    expect(await planJobTool.run({ job_number: 'IRC1068' }, ctx() as never)).toMatchObject({ isError: true })
    expect(planNow).not.toHaveBeenCalled()
    expect(planJobTool.permission).toBe('actions.review')
  })
})

describe('what\'s next on a job', () => {
  it('says when nothing else needs the owner', () => {
    expect(nextOnJob(null, 'IRC1068')).toBe('Nothing else needs you on IRC1068 right now.')
  })
})
