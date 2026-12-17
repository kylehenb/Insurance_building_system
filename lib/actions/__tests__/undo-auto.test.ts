import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// The safety net under auto-confirm: a card IRC ran by itself holds its
// emails, can be undone, and an undo counts against its record and turns off
// the switches that ran it.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)

vi.mock('@/lib/mail/sync', () => ({ mailDb: () => db }))
const activity: Row[] = []
vi.mock('@/lib/activity/log', () => ({ recordActivity: async (e: Row) => { activity.push(e) } }))

const { undoAutoCard, autoRunsSince, autoHoldUntil, HOLD_MINUTES } = await import('../undo-auto')
const { audienceOf } = await import('@/lib/learning/autonomy')

const STEPS = [
  { id: 's1', tool: 'send_email', args: { to: 'jono@oborne.com.au', subject: 'Hi', body: 'x' }, summary: 'Email Jono', status: 'done', held: { draft_id: 'd1', until: '2099-01-01T00:00:00Z' } },
  { id: 's2', tool: 'add_job_note', args: { note: 'x' }, summary: 'Add job note', status: 'done' },
]
const autoCard = (extra: Row = {}): Row => ({
  id: 'k1', tenant_id: 't1', job_id: null, source: 'email', status: 'done', category: 'other', title: 'Book the plumber', outcome: 'Auto-confirmed: 2 steps done',
  steps: structuredClone(STEPS), ai_steps: structuredClone(STEPS), situation: { sender_email: 'jono@oborne.com.au' }, confirmed_at: new Date().toISOString(), ...extra,
})

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  activity.length = 0
  tables.trades = [{ tenant_id: 't1', contact_email: 'jono@oborne.com.au' }]
  tables.action_queue = [autoCard()]
  tables.scheduled_emails = [{ id: 'se1', tenant_id: 't1', gmail_draft_id: 'd1', status: 'scheduled' }]
  tables.learning_events = [{ tenant_id: 't1', feature: 'action_card', source_id: 'k1', outcome: 'auto', created_at: new Date().toISOString(), final: { switches: [{ feature: 'action_step', kind: 'send_email:trade' }, { feature: 'action_step', kind: 'add_job_note' }] } }]
  tables.learning_auto_confirm = [
    { tenant_id: 't1', feature: 'action_step', kind: 'send_email:trade', enabled: true, changed_by: 'u7' },
    { tenant_id: 't1', feature: 'action_step', kind: 'add_job_note', enabled: true, changed_by: 'u7' },
  ]
})

describe('undoAutoCard', () => {
  it('stops the held email, counts the card and its steps as wrong, and turns off the switches that ran it', async () => {
    const out = await undoAutoCard(db as never, 't1', 'u1', 'k1', 'wrong plumber')
    expect(out.stopped).toEqual(['Email Jono'])
    expect(out.alreadyDone).toEqual(['Add job note'])
    expect(tables.scheduled_emails[0].status).toBe('cancelled')
    expect(out.switchedOff.map(s => s.kind)).toEqual(['send_email:trade', 'add_job_note'])
    expect(tables.learning_auto_confirm.every(r => !r.enabled && typeof r.off_reason === 'string')).toBe(true)
    const decisions = tables.learning_events.filter(e => e.outcome !== 'auto')
    expect(decisions.map(e => [e.feature, e.kind, e.outcome])).toEqual([
      ['action_card', 'other', 'skipped'], ['action_step', 'send_email:trade', 'skipped'], ['action_step', 'add_job_note', 'skipped'],
    ])
    expect(decisions[0].instruction).toMatch(/wrong plumber/)
    expect(tables.action_queue[0].outcome).toBe('Auto-confirmed, then undone (1 email stopped)')
    expect(activity[0]).toMatchObject({ event: 'undo_auto_card', userId: 'u1' })
  })

  it('refuses a card a person confirmed, and one already undone', async () => {
    tables.action_queue = [autoCard({ outcome: '2 steps done' })]
    await expect(undoAutoCard(db as never, 't1', 'u1', 'k1')).rejects.toThrow(/ran by itself/)
    tables.action_queue = [autoCard({ outcome: 'Auto-confirmed, then undone' })]
    await expect(undoAutoCard(db as never, 't1', 'u1', 'k1')).rejects.toThrow(/already been undone/)
  })

  it('lists what ran by itself for the briefing, not what was undone', async () => {
    tables.action_queue.push(autoCard({ id: 'k2', title: 'Undone one', outcome: 'Auto-confirmed, then undone' }))
    const runs = await autoRunsSince(db as never, 't1', new Date(Date.now() - 86_400_000).toISOString())
    expect(runs).toEqual([{ card_id: 'k1', title: 'Book the plumber', held: ['Email Jono'] }])
  })

  it('holds emails for a while before they go', async () => {
    const now = new Date('2026-12-17T02:00:00Z')
    const at = new Date(await autoHoldUntil(db as never, 't1', now))
    expect(at.getTime() - now.getTime()).toBeGreaterThanOrEqual(HOLD_MINUTES * 60_000)
  })
})

describe('audienceOf', () => {
  beforeEach(() => {
    tables.jobs = [{ id: 'j1', tenant_id: 't1', insured_email: 'mike@home.net', order_sender_email: 'mailer@primeeco.tech', client_id: 'c1' }]
    tables.clients = [{ tenant_id: 't1', submission_email: 'claims@castle.com.au', adjuster_submission_email: null }]
  })
  it('tells the homeowner, the insurer, a trade and anyone else apart — the riskiest wins', async () => {
    const a = (to: string, job: string | null = 'j1') => audienceOf(db as never, 't1', job, { to })
    expect(await a('Mike <mike@home.net>')).toBe('insured')
    expect(await a('mailer@primeeco.tech')).toBe('insurer')
    expect(await a('someone@primeeco.tech')).toBe('insurer')
    expect(await a('claims@castle.com.au', null)).toBe('insurer')
    expect(await a('jono@oborne.com.au')).toBe('trade')
    expect(await a('jono@oborne.com.au, mike@home.net')).toBe('insured')
    expect(await a('bob@example.com')).toBe('other')
    // A reply with no address goes to whoever the card was about
    expect(await audienceOf(db as never, 't1', null, {}, 'jono@oborne.com.au')).toBe('trade')
  })
})
