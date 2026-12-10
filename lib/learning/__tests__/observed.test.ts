import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readdirSync, readFileSync } from 'fs'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Learning from everything the office does (plan Phase 3; tech spec §24.10):
// observed actions, cards comparing themselves with what was done, and the
// counted patterns the manual and the nightly review read.

const tables: Record<string, Row[]> = {}
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))
vi.mock('@/lib/health/ai-usage', () => ({ trackAi: (_m: unknown, fn: () => unknown) => fn() }))
const { observeAction, isObserved, matchStep, OBSERVED_EVENTS, OBSERVED_FEATURE } = await import('../observed')
const { countPatterns, formatPatterns, officePatterns, patternsKey } = await import('../patterns')
const { readiness } = await import('../auto-confirm')
const { MCP_TOOLS } = await import('@/lib/mcp/tools')

const db = () => fakeSupabase(tables) as never
const AT = new Date('2026-12-10T03:00:00Z')
const base = { tenantId: 't1', userId: 'u1', jobId: 'j1', via: 'app', summary: 'Work order WO-12 sent to Brush Bros', at: AT }

function card(over: Row = {}): Row {
  const steps = [
    { id: 's1', tool: 'send_work_order', args: { work_order: 'WO-12', to: 'dave@brushbros.com.au' }, summary: 'Send the work order to Brush Bros', kind: 'email' },
    { id: 's2', tool: 'send_email', args: { to: 'homeowner@mail.com', subject: 'Painter booked' }, summary: 'Tell the homeowner', kind: 'email' },
  ]
  return {
    id: 'c1', tenant_id: 't1', job_id: 'j1', source: 'plan', source_ref: 'j1:job', title: 'Painter next', category: 'other', status: 'pending',
    steps, ai_steps: steps, situation: { kind: 'plan', stage: 'in_repair' }, created_at: '2026-12-10T01:00:00Z', ...over,
  }
}

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.jobs = [{ id: 'j1', tenant_id: 't1', job_number: 'IRC1068', insurer: 'Suncorp', phase: 'in_repair' }]
  tables.learning_events = []
  tables.action_queue = []
})

describe('what is learned from', () => {
  it('the office\'s own workflow actions on a job, not card steps, views, system events or failures', () => {
    const a = { event: 'send_work_order', via: 'app', outcome: 'done', userId: 'u1', jobId: 'j1', trigger: null }
    expect(isObserved(a)).toBe(true)
    expect(isObserved({ ...a, via: 'voice' })).toBe(true)
    expect(isObserved({ ...a, trigger: { kind: 'card', ref: 'c1' } })).toBe(false)
    expect(isObserved({ ...a, via: 'system' })).toBe(false)
    expect(isObserved({ ...a, outcome: 'failed' })).toBe(false)
    expect(isObserved({ ...a, jobId: null })).toBe(false)
    expect(isObserved({ ...a, event: 'find_job' })).toBe(false)
    expect(isObserved({ ...a, event: 'confirm_action_card' })).toBe(false)
  })

  it('every observed event is a connector tool or one of the app\'s own events', () => {
    const tools = new Set(MCP_TOOLS.map(t => t.name))
    expect(OBSERVED_EVENTS.filter(e => !tools.has(e) && e !== 'job.stage')).toEqual([])
    // …and the app routes really name them (Phase 0)
    const named = new Set<string>()
    const walk = (dir: string) => {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        const p = `${dir}/${f.name}`
        if (f.isDirectory()) { if (f.name !== '__tests__') walk(p) } else if (f.name.endsWith('.ts')) for (const m of readFileSync(p, 'utf8').matchAll(/event: (?:\w+ \? )?'([\w.]+)'/g)) named.add(m[1])
      }
    }
    walk('app/api')
    for (const e of ['send_work_order', 'approve_quote', 'reply_to_email', 'close_job', 'job.stage']) expect(named.has(e)).toBe(true)
  })
})

describe('matchStep', () => {
  const step = { id: 's', tool: 'send_email', args: { to: 'dave@brushbros.com.au' }, summary: '', kind: 'email' as const }
  it('the same tool to the same person; another send to the same person is another way', () => {
    expect(matchStep(step, 'send_email', { to: 'Dave@BrushBros.com.au' })).toBe('same')
    expect(matchStep(step, 'send_email', {})).toBe('same')
    expect(matchStep(step, 'send_email', { to: 'someone@else.com' })).toBeNull()
    expect(matchStep(step, 'reply_to_email', { to: 'dave@brushbros.com.au' })).toBe('another_way')
    expect(matchStep(step, 'reply_to_email', {})).toBeNull()
    expect(matchStep(step, 'book_trade_visit', { to: 'dave@brushbros.com.au' })).toBeNull()
  })
})

describe('observeAction', () => {
  it('keeps the action with its situation and the owner\'s words', async () => {
    const out = await observeAction(db(), { ...base, event: 'book_trade_visit', facts: { trade: 'Brush Bros', owner_said: 'Book Dave first, he is quickest' } })
    expect(out.recorded).toBe(true)
    expect(tables.learning_events[0]).toMatchObject({
      feature: OBSERVED_FEATURE, outcome: 'observed', kind: 'book_trade_visit', instruction: 'Book Dave first, he is quickest',
      situation: { event: 'book_trade_visit', stage: 'in_repair', insurer: 'Suncorp', via: 'app' },
    })
  })

  it('leaves Midcity\'s jobs out', async () => {
    tables.jobs[0].insurer = 'Midcity'
    const out = await observeAction(db(), { ...base, event: 'send_work_order', facts: {} })
    expect(out.recorded).toBe(false)
    expect(tables.learning_events).toEqual([])
  })

  it('a step the card had, done by hand: marked done and counted as right; the card stays for the rest', async () => {
    tables.action_queue.push(card())
    const out = await observeAction(db(), { ...base, event: 'send_work_order', facts: { work_order: 'WO-12', to: 'dave@brushbros.com.au' } })
    expect(out.matched).toEqual([{ cardId: 'c1', stepId: 's1', how: 'same' }])
    const c = tables.action_queue[0] as { status: string; steps: { status?: string; ran_at?: string }[] }
    expect(c.status).toBe('pending')
    expect(c.steps[0]).toMatchObject({ status: 'done', ran_at: AT.toISOString() })
    expect(c.steps[1].status).toBeUndefined()
    expect(tables.learning_events.filter(e => e.feature === 'action_step')).toEqual([expect.objectContaining({ outcome: 'accepted', kind: 'send_work_order' })])
    expect(await readiness(db(), 't1', 'action_step', 'send_work_order')).toMatchObject({ decided: 1, accepted: 1 })
  })

  it('the last step done by hand closes the card, recorded as confirmed (steps counted once)', async () => {
    const c = card()
    ;(c.steps as Row[])[0] = { ...(c.steps as Row[])[0], status: 'done', ran_at: '2026-12-10T02:00:00Z' }
    tables.action_queue.push(c)
    const out = await observeAction(db(), { ...base, event: 'send_email', facts: { to: 'homeowner@mail.com' } })
    expect(out.closed).toEqual(['c1'])
    expect(tables.action_queue[0]).toMatchObject({ status: 'done', outcome: 'Done by the office outside the card' })
    expect(tables.learning_events.filter(e => e.feature === 'action_card')).toEqual([expect.objectContaining({ outcome: 'accepted', kind: 'other' })])
    expect(tables.learning_events.filter(e => e.feature === 'action_step')).toHaveLength(1)
  })

  it('done another way: set aside, and nothing counted against the card', async () => {
    const c = card({ steps: [card().steps && (card().steps as Row[])[1]], ai_steps: [(card().steps as Row[])[1]] })
    tables.action_queue.push(c)
    const out = await observeAction(db(), { ...base, event: 'reply_to_email', facts: { to: 'homeowner@mail.com' } })
    expect(out.matched[0].how).toBe('another_way')
    expect(tables.action_queue[0]).toMatchObject({ status: 'done', outcome: 'Done another way by the office' })
    expect(tables.learning_events.filter(e => e.feature === 'action_card' || e.feature === 'action_step')).toEqual([])
  })

  it('only cards that were there before the action; one action, one step', async () => {
    tables.action_queue.push(card({ created_at: '2026-12-10T04:00:00Z' }))
    const later = await observeAction(db(), { ...base, event: 'send_work_order', facts: {} })
    expect(later.matched).toEqual([])
    tables.action_queue[0].created_at = '2026-12-10T01:00:00Z'
    ;(tables.action_queue[0].steps as Row[])[1] = { ...(tables.action_queue[0].steps as Row[])[1], tool: 'send_work_order', args: {} }
    const once = await observeAction(db(), { ...base, event: 'send_work_order', facts: {} })
    expect(once.matched).toHaveLength(1)
  })

  it('something the job\'s card didn\'t suggest is a miss for the nightly review — not counted against it', async () => {
    tables.action_queue.push(card())
    const out = await observeAction(db(), { ...base, event: 'create_invoice', summary: 'Invoice INV-9 created', facts: { owner_said: 'Invoice them now, the painter is done' } })
    expect(out.missed).toBe('c1')
    expect(tables.learning_events.find(e => e.outcome === 'missed')).toMatchObject({
      feature: 'action_card', kind: 'other', instruction: 'Invoice them now, the painter is done', changes: [expect.stringContaining('MISSED: the office invoice created')],
    })
    expect(await readiness(db(), 't1', 'action_card', 'other')).toMatchObject({ decided: 0 })
    // A note isn't something the card should have suggested
    expect((await observeAction(db(), { ...base, event: 'add_job_note', facts: {} })).missed).toBeNull()
  })
})

describe('patterns', () => {
  const row = (job: string, event: string, day: number, facts: Row | null = null) => ({ job_id: job, event, facts, created_at: new Date(Date.UTC(2026, 10, day)).toISOString() })

  it('counts what came next on each job, ignoring repeats, far-apart steps and non-workflow entries', () => {
    const rows = [
      ...['a', 'b', 'c'].flatMap((j, i) => [
        row(j, 'approve_quote', 1 + i), row(j, 'approve_quote', 1 + i), row(j, 'add_job_note', 1 + i),
        row(j, 'send_for_signature', 2 + i), row(j, 'job.phase', 3 + i, { to: { phase: 'in_repair' } }),
      ]),
      row('d', 'approve_quote', 1), row('d', 'create_invoice', 20),
    ]
    const p = countPatterns(rows)
    expect(p[0]).toEqual({ after: 'approve_quote', next: 'send_for_signature', times: 3, of: 3 })
    expect(p).toContainEqual({ after: 'send_for_signature', next: 'phase:in_repair', times: 3, of: 3 })
    const text = formatPatterns(p)
    expect(text).toContain('After quote approved → sent for signature: 3 of 3 times')
    expect(text).toContain('job moved to "In repair"')
    expect(text.split('\n').slice(1).join('\n')).not.toMatch(/days?\b|hours?\b/i)
    expect(patternsKey(p)).toBe('approve_quote>send_for_signature|send_for_signature>phase:in_repair')
  })

  it('reads the last 90 days\' log, leaving Midcity out', async () => {
    tables.jobs.push({ id: 'm1', tenant_id: 't1', insurer: 'Midcity' })
    tables.activity_log = ['j1', 'j2', 'j3', 'm1', 'm1', 'm1'].flatMap((j, i) => [
      { tenant_id: 't1', outcome: 'done', ...row(j, 'approve_quote', 1 + i) },
      { tenant_id: 't1', outcome: 'done', ...row(j, 'close_job', 2 + i) },
    ])
    const p = await officePatterns(db(), 't1', new Date('2026-12-10T00:00:00Z'))
    expect(p).toEqual([{ after: 'approve_quote', next: 'close_job', times: 3, of: 3 }])
  })
})

describe('the manual and the nightly review read the patterns', () => {
  function writer(pages: Row[]) {
    const calls: string[] = []
    const client = { beta: { messages: { stream: (p: { messages: { content: string }[] }) => {
      calls.push(p.messages[0].content)
      return { finalMessage: async () => ({ model: 'm', stop_reason: 'end_turn', usage: {}, content: [{ type: 'text', text: JSON.stringify({ pages }) }] }) }
    } } } }
    return { client: client as never, calls }
  }

  it('rewrites the stage pages when a pattern appears, with no new lessons; not again until one changes', async () => {
    const { writeManual } = await import('@/lib/manual/writer')
    const { savePage } = await import('@/lib/manual/pages')
    const { MANUAL_MARK } = await import('@/lib/manual/read')
    tables.manual_pages = []
    tables.manual_page_versions = []
    tables.learning_lessons = []
    tables.learning_reviews = [{ tenant_id: 't1', feature: MANUAL_MARK, reviewed_to: '2026-12-01T00:00:00Z', summary: {} }]
    await savePage(db(), 't1', { path: 'stages/5-signature', title: 'Signature', body: 'Send it.', updatedBy: 'seed', reason: 'x' })
    tables.activity_log = ['j1', 'j2', 'j3'].flatMap((j, i) => [
      { tenant_id: 't1', outcome: 'done', job_id: j, event: 'approve_quote', created_at: `2026-11-0${i + 1}T00:00:00Z` },
      { tenant_id: 't1', outcome: 'done', job_id: j, event: 'send_for_signature', created_at: `2026-11-0${i + 1}T05:00:00Z` },
    ])
    const now = new Date('2026-12-10T00:00:00Z')
    const first = writer([{ path: 'stages/5-signature', title: 'Signature', keys: [], body: 'Send for signature once the quote is approved (3 of 3 times).', reason: 'What the office does next' }])
    expect((await writeManual(db(), { tenantId: 't1', client: first.client, now })).changed).toEqual(['stages/5-signature'])
    expect(first.calls[0]).toContain('After quote approved → sent for signature: 3 of 3 times')
    const again = writer([])
    expect((await writeManual(db(), { tenantId: 't1', client: again.client, now })).mode).toBe('skipped')
    expect(again.calls).toEqual([])
  })

  it('the review of the job\'s cards gets them, and misses are explained; office actions aren\'t reviewed', async () => {
    const { REVIEW_SYSTEM_PROMPT } = await import('../review')
    expect(REVIEW_SYSTEM_PROMPT).toContain('A case marked missed')
    expect(REVIEW_SYSTEM_PROMPT).toContain('never for timing')
    const { reviewAll } = await import('../review')
    tables.learning_events = [{ id: 'e1', tenant_id: 't1', feature: OBSERVED_FEATURE, kind: 'send_email', outcome: 'observed', situation: {}, created_at: new Date().toISOString() }]
    const create = vi.fn()
    expect(await reviewAll(db(), { client: { beta: { messages: { create } } } as never })).toEqual([])
    expect(create).not.toHaveBeenCalled()
  })
})
