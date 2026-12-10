import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

// The who-did-what log as the learning module's record of what the office
// does (docs/self-improving-office-plan.md, Phase 0): each entry can say what
// was done (event, named after the matching connector tool), its details
// (facts) and what set it off (a card or an email).

type Row = Record<string, unknown>
const db: Record<string, Row[]> = {}
let nextId = 1
/** Simulates the structured columns' migration not being applied yet */
let columnsMissing = false
function query(table: string) {
  const preds: ((r: Row) => boolean)[] = []
  let op: { kind: 'insert'; row: Row } | null = null
  const rows = () => (db[table] ??= [])
  const run = () => {
    if (op?.kind === 'insert') {
      if (columnsMissing && ['event', 'facts', 'trigger_kind', 'trigger_ref'].some(k => k in op!.row)) {
        return { data: null, error: { code: 'PGRST204', message: "Could not find the 'event' column of 'activity_log' in the schema cache" } }
      }
      const row = { id: `${table}-${nextId++}`, created_at: new Date().toISOString(), ...op.row }
      rows().push(row)
      return { data: [row], error: null }
    }
    const hit = rows().filter(r => preds.every(p => p(r)))
    return { data: hit.map(r => ({ ...r })), error: null }
  }
  const b: Record<string, unknown> = {
    select: () => b, order: () => b, limit: () => b,
    eq: (c: string, v: unknown) => { preds.push(r => r[c] === v); return b },
    is: (c: string, v: unknown) => { preds.push(r => (r[c] ?? null) === v); return b },
    ilike: (c: string, v: string) => { preds.push(r => String(r[c]).toLowerCase() === v.toLowerCase()); return b },
    in: (c: string, v: unknown[]) => { preds.push(r => v.includes(r[c])); return b },
    insert: (row: Row) => { op = { kind: 'insert', row }; return b },
    single: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error } },
    maybeSingle: async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.error } },
    then: (res: (v: unknown) => unknown) => Promise.resolve(run()).then(res),
  }
  return b
}
const service = { from: query }
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => service, createClient: async () => service }))

const { recordActivity, recordSystemEvent, compactFacts, SYSTEM_EVENTS } = await import('@/lib/activity/log')
const { callTool } = await import('@/lib/mcp/server')
type McpTool = import('@/lib/mcp/server').McpTool

beforeEach(() => {
  columnsMissing = false
  vi.spyOn(console, 'error').mockImplementation(() => {})
  db.users = [{ id: 'kyle', tenant_id: 't1', name: 'Kyle', role: 'admin' }]
  db.jobs = [{ id: 'j1', tenant_id: 't1', job_number: 'IRC1001' }]
  db.permission_defaults = []
  db.user_permission_overrides = []
  db.activity_log = []
  db.approval_requests = []
})

describe('structured activity entries', () => {
  it('keeps what was done, its details and what set it off', async () => {
    await recordActivity({
      tenantId: 't1', userId: 'kyle', action: 'send.signing', summary: 'Sent for signature', jobId: 'j1', via: 'app',
      event: 'send_for_signature', facts: { quote_id: 'q1', amount: 1200 }, trigger: { kind: 'card', ref: 'card-1' }, service: service as never,
    })
    expect(db.activity_log[0]).toMatchObject({
      action: 'send.signing', event: 'send_for_signature', facts: { quote_id: 'q1', amount: 1200 }, trigger_kind: 'card', trigger_ref: 'card-1',
    })
  })

  it('leaves the new columns out when nothing says them', async () => {
    await recordActivity({ tenantId: 't1', userId: 'kyle', action: 'jobs.edit', summary: 'Edited', via: 'app', service: service as never })
    const row = db.activity_log[0]
    expect('event' in row || 'facts' in row || 'trigger_kind' in row).toBe(false)
  })

  it('still records the entry when the migration has not been applied', async () => {
    columnsMissing = true
    await recordActivity({ tenantId: 't1', userId: 'kyle', action: 'jobs.edit', summary: 'Quote approved', via: 'app', event: 'approve_quote', facts: { to: 'approved' }, service: service as never })
    expect(db.activity_log).toHaveLength(1)
    expect(db.activity_log[0]).toMatchObject({ action: 'jobs.edit', summary: 'Quote approved' })
    expect(db.activity_log[0].event).toBeUndefined()
  })

  it('keeps facts small: long text cut, deep nesting and functions dropped', () => {
    const facts = compactFacts({
      body: 'x'.repeat(1000), n: 3, ok: true, none: null, skip: undefined, fn: () => 1, nan: Number.NaN,
      list: Array.from({ length: 50 }, (_, i) => i), deep: { a: { b: 'kept', c: { d: 'too deep' } } },
    }) as Record<string, unknown>
    expect((facts.body as string).length).toBeLessThanOrEqual(301)
    expect(facts).toMatchObject({ n: 3, ok: true, none: null })
    expect('skip' in facts || 'fn' in facts || 'nan' in facts).toBe(false)
    expect(facts.list).toHaveLength(20)
    expect(facts.deep).toEqual({ a: { b: 'kept' } })
    expect(compactFacts({})).toBeNull()
    expect(compactFacts(null)).toBeNull()
  })

  it('a system event is named by its key and keeps its facts', async () => {
    await recordSystemEvent({
      tenantId: 't1', jobId: 'j1', event: 'job.phase', summary: 'Moved to Awaiting signature', service: service as never,
      facts: { from: { phase: 'awaiting_decision', step: null }, to: { phase: 'awaiting_signature', step: 'send_for_signature' } },
    })
    expect(db.activity_log[0]).toMatchObject({
      action: 'job.phase', event: 'job.phase', via: 'system', user_id: null,
      facts: { from: { phase: 'awaiting_decision' }, to: { phase: 'awaiting_signature', step: 'send_for_signature' } },
    })
  })
})

describe('voice, chat and card actions', () => {
  const tool: McpTool = {
    name: 'add_job_note', title: 'Add job note', description: 'Adds a note', permission: 'jobs.notes',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async () => ({ text: 'Added the note to IRC1001.' }),
  }

  it('names the entry after the tool and keeps its arguments', async () => {
    await callTool(tool, { job_number: 'IRC1001', note: 'Roofer coming Tuesday' }, { supabase: service as never, tenantId: 't1', userId: 'kyle' })
    expect(db.activity_log[0]).toMatchObject({
      via: 'voice', action: 'jobs.notes', event: 'add_job_note', job_id: 'j1', facts: { job_number: 'IRC1001', note: 'Roofer coming Tuesday' },
    })
    expect(db.activity_log[0].trigger_kind).toBeUndefined()
  })

  it('a card step says which card it came from', async () => {
    await callTool(tool, { job_number: 'IRC1001', note: 'x' }, { supabase: service as never, tenantId: 't1', userId: 'kyle', via: 'chat', trigger: { kind: 'card', ref: 'card-9' } })
    expect(db.activity_log[0]).toMatchObject({ via: 'app', event: 'add_job_note', trigger_kind: 'card', trigger_ref: 'card-9' })
  })
})

// Events name the matching connector tool, so the same action by hand, by
// voice and from a card read the same (and a card can be compared with what
// was done). Anything else must be a system event (SYSTEM_EVENTS) or a
// deliberate non-tool event listed here.
const NON_TOOL_EVENTS = new Set(['job.stage', 'signing.revoke', 'signing.confirm', 'signing.reminders', 'manual.write'])

function files(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name)
    if (statSync(p).isDirectory()) { if (name !== '__tests__' && name !== 'node_modules') files(p, out) } else if (/\.tsx?$/.test(name)) out.push(p)
  }
  return out
}

describe('event names', () => {
  it('every event an app route records is a connector tool, or a listed non-tool event', () => {
    const root = path.resolve(__dirname, '../../..')
    const toolNames = new Set(files(path.join(root, 'lib/mcp/tools')).flatMap(f =>
      [...readFileSync(f, 'utf8').matchAll(/^\s{2}name: '([a-z_]+)'/gm)].map(m => m[1])))
    expect(toolNames.size).toBeGreaterThan(50)

    const used = new Map<string, string>()
    for (const f of files(path.join(root, 'app/api'))) {
      const src = readFileSync(f, 'utf8')
      for (const m of src.matchAll(/event: (?:[^'\n]*\? )?'([a-z_.]+)'(?: : '([a-z_.]+)')?/g)) {
        for (const e of [m[1], m[2]].filter(Boolean)) used.set(e, f)
      }
      const signing = src.match(/const SIGNING_EVENTS[^{]*\{([^}]*)\}/)
      if (signing) for (const m of signing[1].matchAll(/: '([a-z_.]+)'/g)) used.set(m[1], f)
    }
    expect(used.size).toBeGreaterThan(15)
    const unknown = [...used].filter(([e]) => !toolNames.has(e) && !NON_TOOL_EVENTS.has(e) && !(e in SYSTEM_EVENTS))
    expect(unknown).toEqual([])
  })
})
