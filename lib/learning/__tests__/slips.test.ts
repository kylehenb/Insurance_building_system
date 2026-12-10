import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Improve the owner, don't copy him (plan Phase 4; tech spec §24.11): each
// step's standard comes from what the owner said, an insurer's deadline, or
// "as soon as possible"; how long it actually took is a slip against it.

const tables: Record<string, Row[]> = {}
vi.mock('@/lib/health/errors', () => ({ logError: vi.fn(async () => {}) }))
vi.mock('@/lib/health/ai-usage', () => ({ trackAi: (_m: unknown, fn: () => unknown) => fn() }))
const { officeStandards, setStandard, loadSlips, slipLines, formatStandards, targetLabel, ASAP_HOURS } = await import('../slips')
const { sortSaid } = await import('../sort')

const db = () => fakeSupabase(tables) as never
const NOW = new Date('2026-12-10T00:00:00Z')
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString()
const log = (job: string, event: string, at: string, facts: Row | null = null) => ({ tenant_id: 't1', outcome: 'done', job_id: job, event, facts, created_at: at })
const range = { fromIso: hoursAgo(24 * 7), toIso: NOW.toISOString() }

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.office_standards = []
  tables.activity_log = []
  tables.jobs = ['j1', 'j2', 'j3', 'j4', 'm1'].map(id => ({ id, tenant_id: 't1', job_number: id.toUpperCase(), insurer: id === 'm1' ? 'Midcity' : 'Suncorp', phase: 'awaiting_signature', kpi_booking_due: null, kpi_report_due: null }))
  tables.learning_events = []
  tables.learning_lessons = []
  tables.learning_questions = []
  tables.manual_pages = []
})

describe('standards', () => {
  it('as soon as possible until the owner says otherwise', async () => {
    expect((await officeStandards(db(), 't1')).every(s => s.within_hours === ASAP_HOURS && s.source === 'default')).toBe(true)
    expect(await setStandard(db(), 't1', 'repairs_to_invoice', 48, 'Invoice within two days of finishing', 'u1')).toBe(true)
    expect(await setStandard(db(), 't1', 'repairs_to_invoice', 72, 'Three days is fine', 'u1')).toBe(true)
    expect(await setStandard(db(), 't1', 'not_a_step', 5, null, 'u1')).toBe(false)
    expect(await setStandard(db(), 't1', 'quote_to_signature', -1, null, 'u1')).toBe(false)
    const s = (await officeStandards(db(), 't1')).find(x => x.step === 'repairs_to_invoice')!
    expect(s).toMatchObject({ within_hours: 72, source: 'owner', said: 'Three days is fine' })
    expect(tables.office_standards).toHaveLength(1)
    expect(targetLabel(24)).toBe('same day')
    expect(targetLabel(72)).toBe('within 3 days')
    expect(formatStandards(await officeStandards(db(), 't1'))).toContain('Repairs finished → invoiced: within 3 days (the owner: "Three days is fine")')
  })

  it('are set from what the owner says, never from delays', async () => {
    const create = vi.fn(async () => ({ content: [{ type: 'tool_use', id: 't', name: 'sort_what_was_said', input: {
      decision: 'workflow', stakes: 'low', certain: true, points: [], standards: [{ step: 'quote_to_signature', within_hours: 24 }, { step: 'bogus', within_hours: 5 }],
    } }] }))
    const out = await sortSaid(db(), { tenantId: 't1', userId: 'u1', said: 'Signature requests always go out the same day the quote is approved', source: 'pass_on', client: { beta: { messages: { create } } } as never })
    expect(out.standards).toEqual(['quote_to_signature'])
    expect(out.noted).toContain('Quote approved → sent for signature')
    expect(tables.office_standards[0]).toMatchObject({ step: 'quote_to_signature', within_hours: 24, said: 'Signature requests always go out the same day the quote is approved' })
    const prompt = ((create.mock.calls[0] as unknown[])[0] as { tools: { input_schema: { properties: Record<string, { description?: string }> } }[] }).tools[0].input_schema.properties.standards.description
    expect(prompt).toContain('Never from how long things have taken')
  })
})

describe('slips', () => {
  it('measures each step against its standard: done late, waiting past it, Midcity and closed jobs left out', async () => {
    tables.activity_log.push(
      // Done in 30 hours against same day: late
      log('j1', 'approve_quote', hoursAgo(100)), log('j1', 'send_for_signature', hoursAgo(70)),
      // Done in 2 hours: on time
      log('j2', 'approve_quote', hoursAgo(50)), log('j2', 'send_for_signature', hoursAgo(48)),
      // Approved 50 hours ago, not sent: waiting past it
      log('j3', 'approve_quote', hoursAgo(50)),
      // Approved an hour ago: waiting, not past it
      log('j4', 'approve_quote', hoursAgo(1)),
      log('m1', 'approve_quote', hoursAgo(80)),
    )
    const sl = (await loadSlips(db(), 't1', range, NOW)).find(s => s.step === 'quote_to_signature')!
    expect(sl).toMatchObject({ done: 2, late: 1, avg_hours: 16, waiting: 2, overdue: [{ job_number: 'J3', hours: 50 }], target: 'same day' })
    tables.jobs.find(j => j.id === 'j3')!.phase = 'closed'
    expect((await loadSlips(db(), 't1', range, NOW)).find(s => s.step === 'quote_to_signature')!.waiting).toBe(1)
    const lines = slipLines(await loadSlips(db(), 't1', range, NOW))
    expect(lines).toEqual([]) // average 16 hours is within same day; nothing waiting past it
  })

  it('an insurer deadline on the job comes first; phase moves start the clock', async () => {
    tables.jobs.find(j => j.id === 'j1')!.kpi_booking_due = hoursAgo(10)
    tables.activity_log.push(
      log('j1', 'lodge_order', hoursAgo(100)), log('j1', 'book_inspection', hoursAgo(20)),
      log('j2', 'job.phase', hoursAgo(80), { to: { phase: 'invoicing' } }), log('j2', 'create_invoice', hoursAgo(10)),
    )
    const slips = await loadSlips(db(), 't1', range, NOW)
    expect(slips.find(s => s.step === 'lodged_to_booked')).toMatchObject({ done: 1, late: 0 })
    expect(slips.find(s => s.step === 'repairs_to_invoice')).toMatchObject({ done: 1, late: 1, avg_hours: 70 })
    expect(slipLines(slips)).toEqual(['Repairs finished → invoiced: average 2.9 days, target same day (1 of 1 late).'])
    expect(slipLines(slips, { waitingOnly: true })).toEqual([])
  })

  it('a finished period counts only what finished in it, and no waiting', async () => {
    tables.activity_log.push(log('j1', 'approve_quote', hoursAgo(400)), log('j1', 'send_for_signature', hoursAgo(380)), log('j3', 'approve_quote', hoursAgo(300)))
    const slips = await loadSlips(db(), 't1', { fromIso: hoursAgo(24 * 30), toIso: hoursAgo(24 * 2) }, NOW)
    expect(slips.find(s => s.step === 'quote_to_signature')).toMatchObject({ done: 1, waiting: 0 })
  })
})

describe('where slips are read', () => {
  it('the health review gets them as facts', async () => {
    const { gatherFacts } = await import('@/lib/health/review')
    const slips = [{ step: 'quote_to_signature', label: 'Quote approved → sent for signature', target: 'same day', within_hours: 24, done: 3, avg_hours: 30, late: 2, waiting: 1, overdue: [{ job_number: 'IRC1068', hours: 50 }] }]
    const period = { kind: 'week' as const, offset: 1, from: '2026-11-30', to: '2026-12-07', label: 'Week of 30 Nov' }
    const facts = await gatherFacts(db(), 't1', period, [], NOW, slips)
    expect(facts.map(f => f.text)).toContainEqual('Quote approved → sent for signature (standard: same day): 3 done in the period, average 1.3 days, 2 later than the standard or the insurer\'s deadline: 1 waiting at the end of it, 1 already past the standard (IRC1068).')
  })
})

describe('the manual', () => {
  it('rewrites the standards page when the owner sets a standard, and cards read it at once', async () => {
    const { writeManual } = await import('@/lib/manual/writer')
    const { savePage } = await import('@/lib/manual/pages')
    const { manualLearning, MANUAL_MARK } = await import('@/lib/manual/read')
    tables.manual_page_versions = []
    tables.learning_reviews = [{ tenant_id: 't1', feature: MANUAL_MARK, reviewed_to: '2026-12-01T00:00:00Z', summary: { patterns_key: '#' } }]
    await savePage(db(), 't1', { path: 'standards', title: 'Standards', body: 'As soon as possible.', updatedBy: 'seed', reason: 'x' })
    const calls: string[] = []
    const client = { beta: { messages: { stream: (p: { messages: { content: string }[] }) => {
      calls.push(p.messages[0].content)
      return { finalMessage: async () => ({ model: 'm', stop_reason: 'end_turn', usage: {}, content: [{ type: 'text', text: JSON.stringify({ pages: [] }) }] }) }
    } } } } as never
    expect((await writeManual(db(), { tenantId: 't1', client, now: NOW })).mode).toBe('skipped')
    await setStandard(db(), 't1', 'quote_to_signature', 24, 'Same day, always', 'u1')
    expect(await manualLearning(db(), 't1', { phase: 'awaiting_signature' })).toContain('Quote approved → sent for signature: same day (the owner: "Same day, always")')
    expect((await writeManual(db(), { tenantId: 't1', client, now: NOW })).mode).toBe('update')
    expect(calls[0]).toContain('THE OFFICE\'S STANDARDS')
  })
})
