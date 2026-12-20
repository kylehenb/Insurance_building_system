import type { SupabaseClient } from '@supabase/supabase-js'
import { callTool, type McpContext, type McpTool } from '@/lib/mcp/server'
import { REPORT_FIELD_LABELS } from '@/lib/mcp/tools/reports'
import { money } from '@/lib/mcp/tools/work-orders'
import type { ReportTextField } from '@/lib/reports/edit'
import type { CardStep } from './cards'

// What a step that changes a record will change, side by side: each report
// field, quote setting or quote line as it is now and as the step would
// leave it. Read through the same read tools the voice connector uses
// (get_report, get_quote), so "now" is what the app shows. Shown on the step
// (lib/actions/steps.ts stepDetail, components/actions/StepPanel.tsx); a
// change tied to one of the step's own fields (`field`) can be edited there.

export type StepChange = {
  label: string
  /** As it is now; null when there's nothing yet (a new line) */
  before: string | null
  /** As the step leaves it; null when it goes (a line removed) */
  after: string | null
  kind: 'change' | 'add' | 'remove'
  /** The step's field this comes from ("fields.conclusion", "notes"): editable in its place */
  field?: string
}

export type StepChanges = { title: string; items: StepChange[]; notes: string[] }

/** Tools whose steps get a "what will change" view */
export const CHANGE_TOOLS = ['update_report', 'update_quote', 'edit_quote_items'] as const

type Reader = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown> | null>

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
const round2 = (n: number) => Math.round(n * 100) / 100
const yesNo = (b: boolean) => (b ? 'Yes' : 'No')
const shown = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)

// ── Reports ──────────────────────────────────────────────────────────────────

async function reportChanges(args: Record<string, unknown>, read: Reader): Promise<StepChanges | null> {
  const data = await read('get_report', { report_id: args.report_id })
  const report = data?.report as { report_ref: string | null; locked: boolean; fields: Record<string, unknown> } | undefined
  if (!report) return { title: 'The report', items: [], notes: ['This report can\'t be found any more — it may have been deleted.'] }
  const items: StepChange[] = []
  const notes: string[] = []
  const given = args.fields && typeof args.fields === 'object' ? args.fields as Record<string, unknown> : {}
  for (const [key, value] of Object.entries(given)) {
    if (typeof value !== 'string') continue
    const before = shown(report.fields[key])
    const after = shown(value)
    if (before === after) continue
    items.push({ label: REPORT_FIELD_LABELS[key as ReportTextField] ?? key, before, after, kind: before ? 'change' : 'add', field: `fields.${key}` })
  }
  if (typeof args.raw_notes === 'string') {
    items.push({ label: REPORT_FIELD_LABELS.raw_report_notes, before: shown(report.fields.raw_report_notes), after: shown(args.raw_notes), kind: 'change', field: 'raw_notes' })
  }
  if (args.generate_from_notes === true) {
    const written = Object.keys(REPORT_FIELD_LABELS).filter(k => k !== 'raw_report_notes' && shown(report.fields[k]))
    notes.push(`When this step runs, the AI writes the report from the raw notes (as "AI Generate" does). The wording isn't known until then${written.length ? `, and it replaces fields already written: ${written.map(k => REPORT_FIELD_LABELS[k as ReportTextField].toLowerCase()).join(', ')}` : ''}. To see the exact words first, ask IRC to write the fields on the step instead.`)
  }
  if (typeof args.lock === 'boolean' && args.lock !== report.locked) {
    items.push({ label: 'Locked (finished)', before: yesNo(report.locked), after: yesNo(args.lock), kind: 'change' })
  }
  if (report.locked && args.lock !== false && (items.some(i => i.field) || args.generate_from_notes === true)) {
    notes.push('The report is locked, so this step will be refused unless it unlocks it first.')
  }
  if (!items.length && !notes.length) notes.push('This step doesn\'t change anything on the report — it already says this.')
  return { title: `${report.report_ref ?? 'The report'} — what will change`, items, notes }
}

// ── Quotes ───────────────────────────────────────────────────────────────────

type Line = {
  item_id: string; room: string | null; description: string | null; qty: number | null; unit: string | null
  rate_labour: number | null; rate_materials: number | null; line_total: number | null; trade: string | null; approval_status?: string | null
}
type Quote = { quote_ref: string | null; status: string | null; locked: boolean; builders_margin_pct: number | null; notes: string | null; total_inc_gst: number; items: Line[] }

/** As the quote prices a line: qty × rates, or its stored total if it has no rates */
const lineTotal = (l: Partial<Line>) =>
  l.qty == null || (l.rate_labour == null && l.rate_materials == null) ? l.line_total ?? 0 : l.qty * ((l.rate_labour ?? 0) + (l.rate_materials ?? 0))

function lineText(l: Partial<Line>): string {
  const rate = (l.rate_labour ?? 0) + (l.rate_materials ?? 0)
  const qty = l.qty != null ? `${l.qty}${l.unit ? ` ${l.unit}` : ''} × ${money(round2(rate))}` : null
  const rates = l.rate_labour != null || l.rate_materials != null ? `labour ${money(round2(l.rate_labour ?? 0))} + materials ${money(round2(l.rate_materials ?? 0))}` : null
  return [
    l.description?.trim() || '(no description)',
    [qty, `= ${money(round2(lineTotal(l)))}`].filter(Boolean).join(' '),
    [rates, l.trade].filter(Boolean).join(' · '),
  ].filter(Boolean).join('\n')
}

const pctText = (fraction: number | null) => (fraction == null ? 'not set' : `${round2(fraction * 100)}%`)
const STATUS: Record<string, string> = { draft: 'Draft (unlocked)', ready: 'Ready (locked)', sent: 'Sent', approved: 'Approved', partially_approved: 'Partly approved', rejected: 'Rejected' }
const statusText = (s: string | null) => (s ? STATUS[s] ?? s : 'no status')

async function loadQuote(args: Record<string, unknown>, read: Reader): Promise<Quote | null> {
  const data = await read('get_quote', { quote_id: args.quote_id })
  return (data?.quote as Quote | undefined) ?? null
}

async function quoteChanges(args: Record<string, unknown>, read: Reader): Promise<StepChanges> {
  const quote = await loadQuote(args, read)
  if (!quote) return { title: 'The quote', items: [], notes: ['This quote can\'t be found any more — it may have been deleted.'] }
  const items: StepChange[] = []
  const notes: string[] = []
  const status = str(args.status)
  if (status && status !== quote.status) {
    items.push({ label: 'Status', before: statusText(quote.status), after: statusText(status), kind: 'change', field: 'status' })
    if (status === 'approved' || status === 'partially_approved') notes.push('Approving locks the quote, records the approved amount, makes the job\'s work orders from it and moves the job on.')
  }
  if (status === 'partially_approved') {
    const ids = new Set(Array.isArray(args.approved_item_ids) ? args.approved_item_ids.map(String) : [])
    const approved = quote.items.filter(i => ids.has(i.item_id))
    const declined = quote.items.filter(i => !ids.has(i.item_id))
    items.push(...approved.map(i => ({ label: `Approved: ${i.room ?? 'Unassigned'}`, before: lineText(i), after: lineText(i), kind: 'change' as const })))
    items.push(...declined.map(i => ({ label: `Declined: ${i.room ?? 'Unassigned'}`, before: lineText(i), after: null, kind: 'remove' as const })))
    const total = round2(approved.reduce((n, i) => n + lineTotal(i), 0))
    notes.push(`${approved.length} line${approved.length === 1 ? '' : 's'} approved (${money(total)} ex GST, before margin), ${declined.length} declined.`)
  }
  if (status === 'rejected' && typeof args.reason === 'string') items.push({ label: 'Reason', before: null, after: shown(args.reason), kind: 'add', field: 'reason' })
  if (typeof args.notes === 'string') items.push({ label: 'Notes', before: shown(quote.notes), after: shown(args.notes), kind: 'change', field: 'notes' })
  const margin = num(args.builders_margin_pct)
  if (margin !== null && round2(margin / 100) !== round2(quote.builders_margin_pct ?? -1)) {
    items.push({ label: 'Builder\'s margin', before: pctText(quote.builders_margin_pct), after: `${round2(margin)}%`, kind: 'change', field: 'builders_margin_pct' })
  }
  if (quote.locked && status !== 'draft' && (typeof args.notes === 'string' || margin !== null)) notes.push('The quote is locked, so its margin and notes can\'t change unless the step unlocks it (status Draft).')
  if (!items.length && !notes.length) notes.push('This step doesn\'t change anything on the quote — it already says this.')
  return { title: `${quote.quote_ref ?? 'The quote'} (${money(quote.total_inc_gst)} inc GST) — what will change`, items, notes }
}

/** A library or earlier line a new line is taken from: its wording and rates */
async function sourceLine(db: SupabaseClient, tenantId: string, add: Record<string, unknown>): Promise<Partial<Line> | null> {
  if (str(add.copy_from_item_id)) {
    const { data } = await db.from('scope_items').select('item_description, unit, rate_labour, rate_materials, trade').eq('tenant_id', tenantId).eq('id', str(add.copy_from_item_id)).maybeSingle()
    const r = data as { item_description: string | null; unit: string | null; rate_labour: number | null; rate_materials: number | null; trade: string | null } | null
    return r ? { description: r.item_description, unit: r.unit, rate_labour: r.rate_labour, rate_materials: r.rate_materials, trade: r.trade } : null
  }
  if (str(add.library_item_id)) {
    const { data } = await db.from('scope_library').select('item_description, unit, labour_per_unit, materials_per_unit, trade').eq('tenant_id', tenantId).eq('id', str(add.library_item_id)).maybeSingle()
    const r = data as { item_description: string | null; unit: string | null; labour_per_unit: number | null; materials_per_unit: number | null; trade: string | null } | null
    return r ? { description: r.item_description, unit: r.unit, rate_labour: r.labour_per_unit, rate_materials: r.materials_per_unit, trade: r.trade } : null
  }
  return null
}

/** A line's fields as the tool takes them (description, qty…) over a line */
function withFields(line: Partial<Line>, given: Record<string, unknown>): Partial<Line> {
  const out = { ...line }
  if (typeof given.room === 'string' && given.room.trim()) out.room = given.room.trim()
  if (typeof given.description === 'string') out.description = given.description.trim()
  if (typeof given.unit === 'string') out.unit = given.unit.trim()
  if (typeof given.trade === 'string') out.trade = given.trade.trim()
  for (const k of ['qty', 'rate_labour', 'rate_materials'] as const) if (num(given[k]) !== null) out[k] = num(given[k])
  return out
}

const CHANGED_LABEL: Record<string, string> = { room: 'room', description: 'description', qty: 'quantity', unit: 'unit', rate_labour: 'labour rate', rate_materials: 'materials rate', trade: 'trade' }

async function quoteItemChanges(args: Record<string, unknown>, read: Reader, db: SupabaseClient, tenantId: string): Promise<StepChanges> {
  const quote = await loadQuote(args, read)
  if (!quote) return { title: 'The quote', items: [], notes: ['This quote can\'t be found any more — it may have been deleted.'] }
  const byId = new Map(quote.items.map(i => [i.item_id, i]))
  const items: StepChange[] = []
  const notes: string[] = []
  let estimated = false
  let after = quote.items.reduce((n, i) => n + lineTotal(i), 0)
  const before = after

  for (const id of Array.isArray(args.remove) ? args.remove.map(String) : []) {
    const line = byId.get(id)
    if (!line) { notes.push('A line this step removes isn\'t on the quote any more.'); continue }
    items.push({ label: `Remove · ${line.room ?? 'Unassigned'}`, before: lineText(line), after: null, kind: 'remove' })
    after -= lineTotal(line)
  }
  for (const u of Array.isArray(args.update) ? args.update as Record<string, unknown>[] : []) {
    const line = byId.get(str(u.item_id))
    if (!line) { notes.push('A line this step changes isn\'t on the quote any more.'); continue }
    const next = withFields(line, u)
    const what = (Object.keys(CHANGED_LABEL) as (keyof Line)[]).filter(k => k in u && String(next[k] ?? '') !== String(line[k] ?? ''))
    if (!what.length) continue
    items.push({ label: `Change ${what.map(k => CHANGED_LABEL[k]).join(', ')} · ${line.room ?? 'Unassigned'}`, before: lineText(line), after: lineText(next), kind: 'change' })
    after += lineTotal(next) - lineTotal(line)
  }
  for (const a of Array.isArray(args.add) ? args.add as Record<string, unknown>[] : []) {
    const source = await sourceLine(db, tenantId, a)
    const fromLibrary = !!str(a.library_item_id)
    if (fromLibrary) estimated = true
    const line = withFields(source ?? {}, a)
    const from = fromLibrary ? ' (from the scope library)' : str(a.copy_from_item_id) ? ' (copied from an earlier quote)' : ''
    items.push({ label: `Add · ${line.room ?? 'Unassigned'}${from}`, before: null, after: lineText(line), kind: 'add' })
    after += lineTotal(line)
  }

  if (items.length) {
    items.push({
      label: 'Line items subtotal (ex GST, before margin)',
      before: money(round2(before)),
      after: `${estimated ? 'about ' : ''}${money(round2(after))} (${after >= before ? '+' : '−'}${money(round2(Math.abs(after - before)))})`,
      kind: 'change',
    })
  }
  if (estimated) notes.push('Library lines take this insurer\'s rates when they\'re added, so the new subtotal is close but not exact.')
  notes.push('Preliminaries (insurance, levies) are re-priced after the change.')
  if (quote.locked) notes.push(`The quote is ${statusText(quote.status).toLowerCase()} and locked, so this step will be refused unless it's unlocked first.`)
  return { title: `${quote.quote_ref ?? 'The quote'} (${money(quote.total_inc_gst)} inc GST now) — what will change`, items, notes }
}

/** What the step will change, side by side, or null for a step that doesn't change a record shown this way */
export async function stepChanges(step: CardStep, tools: McpTool[], ctx: McpContext): Promise<StepChanges | null> {
  if (!(CHANGE_TOOLS as readonly string[]).includes(step.tool)) return null
  const read: Reader = async (name, args) => {
    const tool = tools.find(t => t.name === name)
    if (!tool) return null
    const out = await callTool(tool, args, ctx)
    return out.isError ? null : out.data ?? null
  }
  const db = ctx.supabase as unknown as SupabaseClient
  if (step.tool === 'update_report') return reportChanges(step.args, read)
  if (step.tool === 'update_quote') return quoteChanges(step.args, read)
  return quoteItemChanges(step.args, read, db, ctx.tenantId)
}
