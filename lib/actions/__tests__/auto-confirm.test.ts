import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// A just-made card runs by itself only when its category is set to
// auto-confirm — as the person who turned it on — and is never learned from.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables)

const ran: string[] = []
const sent: Record<string, unknown>[] = []
const tool = (name: string) => ({
  name, title: name, description: name, inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: false }, run: vi.fn(async (a: Record<string, unknown>, ctx: { userId: string }) => {
    ran.push(`${name} as ${ctx.userId}`)
    if (name === 'send_email') { sent.push(a); return { text: 'ok', data: { draft_id: 'd9' } } }
    return { text: 'ok' }
  }),
})
vi.mock('@/lib/mcp/tools', () => ({ MCP_TOOLS: [tool('add_job_note'), tool('file_conversation'), tool('send_email')] }))
vi.mock('@/lib/mail/sync', () => ({ mailDb: () => db, getMailbox: async () => ({ id: 'mb1' }) }))
let level = 'allowed'
vi.mock('@/lib/permissions/resolve', () => ({ permissionLevel: async () => level, refusalMessage: () => 'no' }))

const { autoConfirmCard, mayAutoConfirm } = await import('../auto-confirm')

const STEPS = [
  { id: 's1', tool: 'file_conversation', args: { job_number: 'IRC1' }, summary: 'File on IRC1', kind: 'filing' },
  { id: 's2', tool: 'add_job_note', args: { note: 'x' }, summary: 'Add job note — x', kind: 'change' },
]
const card = (extra: Row = {}): Row => ({
  id: 'k1', tenant_id: 't1', source: 'email', source_ref: 'th1', status: 'pending', category: 'invoice', starred_by: null, error_log: null,
  steps: structuredClone(STEPS), ai_steps: structuredClone(STEPS), situation: {}, attempts: 1, ...extra,
})

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  ran.length = 0
  level = 'allowed'
  tables.learning_auto_confirm = [{ tenant_id: 't1', feature: 'action_card', kind: 'invoice', enabled: true, changed_by: 'u7' }]
})

describe('autoConfirmCard', () => {
  it('runs every step as the person who turned it on, says so, and records the run — never as a decision to learn from', async () => {
    tables.action_queue = [card()]
    const done = await autoConfirmCard(db as never, 't1', 'k1')
    expect(done?.status).toBe('done')
    expect(ran).toEqual(['file_conversation as u7', 'add_job_note as u7'])
    expect(tables.action_queue[0]).toMatchObject({ outcome: 'Auto-confirmed: 2 steps done', confirmed_by: 'u7' })
    expect(tables.learning_events).toHaveLength(1)
    expect(tables.learning_events[0]).toMatchObject({ feature: 'action_card', outcome: 'auto', source_id: 'k1', final: { switches: [{ feature: 'action_card', kind: 'invoice' }] } })
  })

  it('leaves one card in ten for a person — a spot check that keeps the record honest', async () => {
    const { isSpotCheck } = await import('../auto-confirm')
    const ids = Array.from({ length: 200 }, (_, i) => `card-${i}`)
    const held = ids.filter(isSpotCheck)
    expect(held.length).toBeGreaterThan(5)
    expect(held.length).toBeLessThan(40)
    expect(isSpotCheck(held[0])).toBe(true)
    tables.action_queue = [card({ id: held[0] })]
    expect(await autoConfirmCard(db as never, 't1', held[0])).toBeNull()
    expect(ran).toEqual([])
  })

  it('leaves the card when auto-confirm is off for its category', async () => {
    tables.action_queue = [card({ category: 'other' })]
    expect(await autoConfirmCard(db as never, 't1', 'k1')).toBeNull()
    tables.learning_auto_confirm[0].enabled = false
    tables.action_queue = [card()]
    expect(await autoConfirmCard(db as never, 't1', 'k1')).toBeNull()
    expect(ran).toEqual([])
    expect(tables.action_queue[0].status).toBe('pending')
  })

  it('leaves it when the person it runs as may no longer confirm cards', async () => {
    level = 'approval'
    tables.action_queue = [card()]
    expect(await autoConfirmCard(db as never, 't1', 'k1')).toBeNull()
    expect(ran).toEqual([])
  })

  it('never runs a starred card, a follow-up, an unfinished card or one with nothing to do', () => {
    expect(mayAutoConfirm(card() as never)).toBe(true)
    expect(mayAutoConfirm(card({ starred_by: 'u1' }) as never)).toBe(false)
    expect(mayAutoConfirm(card({ source: 'followup' }) as never)).toBe(false)
    expect(mayAutoConfirm(card({ error_log: 'The AI didn\'t finish the card' }) as never)).toBe(false)
    expect(mayAutoConfirm(card({ steps: [] }) as never)).toBe(false)
    expect(mayAutoConfirm(card({ status: 'no_action' }) as never)).toBe(false)
  })
})

describe('auto-confirm by kind of step', () => {
  it('splits emails by who they go to: on for trades doesn\'t run one to an insurer', async () => {
    tables.trades = [{ tenant_id: 't1', contact_email: 'jono@oborne.com.au' }]
    tables.clients = [{ tenant_id: 't1', submission_email: 'claims@castle.com.au', adjuster_submission_email: null }]
    tables.learning_auto_confirm = [{ tenant_id: 't1', feature: 'action_step', kind: 'send_email:trade', enabled: true, changed_by: 'u7' }]
    const email = (to: string) => [{ id: 's1', tool: 'send_email', args: { to, subject: 'Hi', body: 'x' }, summary: 'Email' }]
    tables.action_queue = [card({ category: 'other', steps: email('Jono <jono@oborne.com.au>') })]
    const toTrade = await autoConfirmCard(db as never, 't1', 'k1')
    expect(toTrade?.status).toBe('done')
    // Its email waits a while, so it can be undone
    expect(typeof sent.at(-1)?.send_at).toBe('string')
    expect(new Date(sent.at(-1)!.send_at as string).getTime()).toBeGreaterThan(Date.now() + 14 * 60_000)
    expect(toTrade?.steps[0].held).toMatchObject({ draft_id: 'd9' })
    expect(tables.learning_events.at(-1)).toMatchObject({ outcome: 'auto', final: { switches: [{ feature: 'action_step', kind: 'send_email:trade' }] } })

    tables.action_queue = [card({ category: 'other', steps: email('claims@castle.com.au') })]
    expect(await autoConfirmCard(db as never, 't1', 'k1')).toBeNull()
  })

  it('runs a card when every kind of step on it is on, and not when one isn\'t', async () => {
    tables.learning_auto_confirm = [{ tenant_id: 't1', feature: 'action_step', kind: 'add_job_note', enabled: true, changed_by: 'u7' }]
    tables.action_queue = [card({ category: 'other', steps: [{ id: 's1', tool: 'add_job_note', args: { job_number: 'IRC1', note: 'x' }, summary: 'Note' }] })]
    expect(await autoConfirmCard(db as never, 't1', tables.action_queue[0].id as string)).not.toBeNull()

    tables.action_queue = [card({ category: 'other', steps: [{ id: 's1', tool: 'add_job_note', args: {}, summary: 'Note' }, { id: 's2', tool: 'file_conversation', args: {}, summary: 'File' }] })]
    expect(await autoConfirmCard(db as never, 't1', tables.action_queue[0].id as string)).toBeNull()
  })
})
