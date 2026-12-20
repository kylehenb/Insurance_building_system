import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { applyEdits, cleanEdits, editableKeys, stepFields } from '../step-fields'

// A report or quote step, opened on its card: each thing it changes beside
// what's there now, and a report step's fields editable in their place

vi.mock('@/lib/mcp/server', () => ({ callTool: (tool: { run(a: Row): unknown }, args: Row) => tool.run(args) }))
const { stepChanges } = await import('../step-changes')

const tables: Record<string, Row[]> = {
  scope_library: [{ id: 'lib1', tenant_id: 't1', item_description: 'Supply and fix 10mm plasterboard', unit: 'm2', labour_per_unit: 30, materials_per_unit: 15, trade: 'Plasterer' }],
}
const ctx = { supabase: fakeSupabase(tables), tenantId: 't1', userId: 'u1', via: 'chat' } as never

const report = {
  report_ref: 'IRC1001-R01', locked: false,
  fields: { cause_of_damage: 'Storm', conclusion: null, raw_report_notes: 'roof sheets lifted', resulting_damage: 'Ceiling stained' },
}
const quote = {
  quote_ref: 'IRC1001-Q01', status: 'draft', locked: false, builders_margin_pct: 0.19, notes: null, total_inc_gst: 1500,
  items: [
    { item_id: 'i1', room: 'Kitchen', description: 'Patch ceiling', qty: 2, unit: 'm2', rate_labour: 40, rate_materials: 10, line_total: 100, trade: 'Plasterer' },
    { item_id: 'i2', room: 'Kitchen', description: 'Paint ceiling', qty: 10, unit: 'm2', rate_labour: 20, rate_materials: 5, line_total: 250, trade: 'Painter' },
  ],
}
const tools = [
  { name: 'get_report', run: async () => ({ text: '', data: { report } }) },
  { name: 'get_quote', run: async () => ({ text: '', data: { quote } }) },
] as never
const step = (tool: string, args: Row) => ({ id: 's1', tool, args, summary: '', kind: 'change' as const })

const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    report_id: { type: 'string' },
    fields: { type: 'object', properties: { cause_of_damage: { type: 'string', description: 'Cause of damage' }, conclusion: { type: 'string', description: 'Conclusion' }, attendance_date: { type: 'string', description: 'Date of attendance' } } },
    lock: { type: 'boolean' },
  },
}

describe('a report step\'s fields', () => {
  it('shows only the report fields the step writes, each editable on its own', () => {
    const fields = stepFields(REPORT_SCHEMA, { report_id: 'r1', fields: { conclusion: 'Storm damage, claimable.' } })
    expect(fields.map(f => [f.key, f.type, f.value])).toEqual([['fields.conclusion', 'textarea', 'Storm damage, claimable.'], ['lock', 'checkbox', null]])
    expect(editableKeys(REPORT_SCHEMA)).toEqual(['fields.cause_of_damage', 'fields.conclusion', 'fields.attendance_date', 'lock'])
  })

  it('saves a change to one field inside the others, and clearing it leaves that field alone', () => {
    const args = { report_id: 'r1', fields: { conclusion: 'a', cause_of_damage: 'b' } }
    expect(applyEdits(args, cleanEdits(REPORT_SCHEMA, { 'fields.conclusion': 'Storm damage.', 'fields.bogus': 'x' }))).toEqual({ report_id: 'r1', fields: { conclusion: 'Storm damage.', cause_of_damage: 'b' } })
    expect(applyEdits(args, cleanEdits(REPORT_SCHEMA, { 'fields.conclusion': '', 'fields.cause_of_damage': '' }))).toEqual({ report_id: 'r1' })
  })
})

describe('what a step will change', () => {
  it('a report: each field as it is now and as the step writes it', async () => {
    const out = await stepChanges(step('update_report', { report_id: 'r1', fields: { cause_of_damage: 'Storm — wind lifted roof sheets', conclusion: 'Claimable', resulting_damage: 'Ceiling stained' }, lock: true }), tools, ctx)
    expect(out?.title).toBe('IRC1001-R01 — what will change')
    expect(out?.items).toEqual([
      { label: 'Cause of damage', before: 'Storm', after: 'Storm — wind lifted roof sheets', kind: 'change', field: 'fields.cause_of_damage' },
      { label: 'Conclusion', before: null, after: 'Claimable', kind: 'add', field: 'fields.conclusion' },
      { label: 'Locked (finished)', before: 'No', after: 'Yes', kind: 'change' },
    ])
  })

  it('a report written by the AI when it runs: says the words aren\'t known yet and what it replaces', async () => {
    const out = await stepChanges(step('update_report', { report_id: 'r1', generate_from_notes: true }), tools, ctx)
    expect(out?.notes[0]).toContain('replaces fields already written: cause of damage, resulting damage')
  })

  it('a quote\'s lines: removed, changed and added, with the subtotal before and after', async () => {
    const out = await stepChanges(step('edit_quote_items', {
      quote_id: 'q1', remove: ['i2'], update: [{ item_id: 'i1', qty: 3 }], add: [{ room: 'Lounge', library_item_id: 'lib1', qty: 4 }],
    }), tools, ctx)
    const items = out!.items
    expect(items.map(i => [i.kind, i.label])).toEqual([
      ['remove', 'Remove · Kitchen'],
      ['change', 'Change quantity · Kitchen'],
      ['add', 'Add · Lounge (from the scope library)'],
      ['change', 'Line items subtotal (ex GST, before margin)'],
    ])
    expect(items[1].before).toContain('2 m2 × $50')
    expect(items[1].after).toContain('3 m2 × $50')
    expect(items[2].after).toContain('Supply and fix 10mm plasterboard')
    expect(items[2].after).toContain('4 m2 × $45 = $180')
    // 350 − 250 + 50 + 180
    expect(items[3]).toMatchObject({ before: '$350', after: expect.stringContaining('about $330') })
  })

  it('a quote\'s settings: margin, notes and status, the editable ones tied to the step\'s fields', async () => {
    const out = await stepChanges(step('update_quote', { quote_id: 'q1', builders_margin_pct: 22, notes: 'Excludes carpet', status: 'ready' }), tools, ctx)
    expect(out?.items).toEqual([
      { label: 'Status', before: 'Draft (unlocked)', after: 'Ready (locked)', kind: 'change', field: 'status' },
      { label: 'Notes', before: null, after: 'Excludes carpet', kind: 'change', field: 'notes' },
      { label: 'Builder\'s margin', before: '19%', after: '22%', kind: 'change', field: 'builders_margin_pct' },
    ])
  })

  it('nothing for other steps', async () => {
    expect(await stepChanges(step('send_work_order', {}), tools, ctx)).toBeNull()
  })
})
