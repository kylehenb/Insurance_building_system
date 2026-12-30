import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { money } from '@/lib/mcp/tools/work-orders'
import {
  AVAILABILITIES, BusinessError, CLIENT_TYPES, FIELDS, STATUSES, SUPPLIER_TRADE,
  businessLinks, businessName, createBusiness, deleteBusiness, findBusinesses, loadBusiness, updateBusiness,
  type BusinessKind, type BusinessMatch, type BusinessRow,
} from '@/lib/directory/businesses'
import { permissionLevel } from '@/lib/permissions/resolve'

// Trades, suppliers and clients by voice — the Trades and Clients pages'
// Add, edit and Delete, through the same lib/directory/businesses.ts.

const db = (ctx: McpContext) => ctx.supabase as unknown as SupabaseClient
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_LISTED = 8

/** Each argument, and the column it is for a trade or supplier, and for a client */
interface Arg { trade?: string; client?: string; schema: Record<string, unknown> }
const text = (description: string) => ({ type: 'string', description })
const dollars = (description: string) => ({ type: 'number', description: `Clients: ${description}, dollars.` })
const ARGS: Record<string, Arg> = {
  trades: { trade: 'trade_specialties', schema: { type: 'array', items: { type: 'string' }, description: 'Trades and suppliers: their trade types, main one first, e.g. ["Plumber", "Roof Plumber"]. Replaces the list.' } },
  client_type: { client: 'client_type', schema: { type: 'string', enum: [...CLIENT_TYPES], description: 'Clients: what they are.' } },
  entity_name: { trade: 'entity_name', schema: text('Trades and suppliers: the legal entity, when it differs from the business name.') },
  trading_name: { client: 'trading_name', schema: text('Clients: trading name.') },
  abn: { trade: 'abn', client: 'abn', schema: text('11 digits.') },
  contact_person: { trade: 'primary_contact', schema: text('Trades and suppliers: who to talk to.') },
  email: { trade: 'contact_email', client: 'submission_email', schema: text('Where work orders go (trade or supplier), or reports, quotes and invoices (client). Several: separate with commas.') },
  accounts_email: { trade: 'accounts_email', schema: text('Trades and suppliers: where remittances go, only when it differs from the main email. Blank: they go to the main email. Several: separate with commas.') },
  adjuster_email: { client: 'adjuster_submission_email', schema: text('Clients: the adjuster\'s email for reports and quotes, used ahead of the main one.') },
  mobile: { trade: 'contact_mobile', schema: text('Trades and suppliers.') },
  office_phone: { trade: 'contact_office', schema: text('Trades and suppliers: landline, 1300 or 1800 number.') },
  phone: { client: 'contact_phone', schema: text('Clients.') },
  address: { trade: 'address', client: 'address', schema: text('In full.') },
  status: { trade: 'status', client: 'status', schema: { type: 'string', enum: [...STATUSES], description: 'inactive for one no longer used; its records stay.' } },
  notes: { trade: 'notes', client: 'notes', schema: text('Replaces the notes on file; to add to them, read them first and send the whole text.') },
  can_do_make_safe: { trade: 'can_do_make_safe', schema: { type: 'boolean', description: 'Trades: does make safes.' } },
  can_do_reports: { trade: 'can_do_reports', schema: { type: 'boolean', description: 'Trades: does reports.' } },
  availability: { trade: 'availability', schema: { type: 'string', enum: [...AVAILABILITIES], description: 'Trades: how much work to give them.' } },
  priority: { trade: 'priority_rank', schema: { type: 'integer', minimum: 1, maximum: 5, description: 'Trades: stars, 5 is the highest.' } },
  contact_within_hours: { client: 'kpi_contact_hours', schema: { type: 'number', description: 'Clients: hours to contact the insured. Changes the due dates on their open jobs, as the next three do.' } },
  book_within_hours: { client: 'kpi_booking_hours', schema: { type: 'number', description: 'Clients: hours to book the inspection.' } },
  visit_within_days: { client: 'kpi_visit_days', schema: { type: 'number', description: 'Clients: days to visit.' } },
  report_within_days: { client: 'kpi_report_days', schema: { type: 'number', description: 'Clients: days to report.' } },
  quote_lapse_days: { client: 'decision_lapse_days', schema: { type: 'integer', description: 'Clients: days before an undecided quote lapses.' } },
  send_booking_confirmation: { client: 'send_booking_confirmation', schema: { type: 'boolean', description: 'Clients: send them booking confirmations.' } },
  building_report_fee: { client: 'bar_amount', schema: dollars('building assessment report fee') },
  single_storey_roof_report_fee: { client: 'single_storey_roof_report_amount', schema: dollars('single storey roof report fee') },
  double_storey_roof_report_fee: { client: 'double_storey_roof_report_amount', schema: dollars('double storey roof report fee') },
  leak_detection_report_fee: { client: 'leak_detection_report_amount', schema: dollars('leak detection report fee') },
  make_safe_fee: { client: 'make_safe_amount', schema: dollars('make safe fee') },
  travel_allowance: { client: 'travel_allowance_outside_service_area', schema: dollars('travel allowance outside the service area') },
  builders_margin_percent: { client: 'builders_margin_pct', schema: { type: 'number', description: 'Clients: builder\'s margin on quotes, e.g. 20 for 20%.' } },
}
const ARG_NAMES = Object.keys(ARGS)
const DETAIL_SCHEMA = Object.fromEntries(ARG_NAMES.map(a => [a, ARGS[a].schema]))

/** The columns that are money: seen and set only by people who may see amounts */
const isMoney = (column: string) => ['money', 'percent'].includes(FIELDS.client[column]?.kind ?? '')
const seesMoney = async (ctx: McpContext) => (await permissionLevel(ctx.tenantId, ctx.userId, 'financials.view', ctx.supabase)) === 'allowed'

const error = (t: string): McpToolResult => ({ text: t, isError: true })
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const nounFor = (kind: BusinessKind) => (kind === 'trade' ? 'trade or supplier' : 'client')

function spoken(kind: BusinessKind, column: string, v: unknown): string {
  if (v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length)) return 'blank'
  if (typeof v === 'boolean') return v ? 'yes' : 'no'
  if (Array.isArray(v)) return v.join(', ')
  const f = FIELDS[kind][column]
  if (f?.kind === 'money') return money(Number(v))
  if (f?.kind === 'percent') return `${v}%`
  return f?.kind === 'choice' ? String(v).replace(/_/g, ' ') : String(v)
}

/** The arguments as columns; a message when one doesn't belong to this kind of business */
function columnsFrom(kind: BusinessKind, args: Record<string, unknown>): Record<string, unknown> | McpToolResult {
  const out: Record<string, unknown> = {}
  for (const a of ARG_NAMES) {
    if (args[a] === undefined) continue
    const column = ARGS[a][kind]
    if (!column) return error(`"${a.replace(/_/g, ' ')}" isn't kept for a ${nounFor(kind)}${/phone|mobile/.test(a) ? ` — use ${kind === 'trade' ? 'mobile or office_phone' : 'phone'}` : ''}.`)
    out[column] = args[a]
  }
  return out
}
const isResult = (v: object): v is McpToolResult => 'text' in v && 'isError' in v

function kindFrom(v: unknown): BusinessKind | undefined {
  return v === 'client' ? 'client' : v === 'trade' || v === 'supplier' ? 'trade' : undefined
}

function oneLine({ kind, row }: BusinessMatch): string {
  return [
    businessName(kind, row), kind === 'trade' ? str(row.primary_trade) || 'no trade type' : spoken('client', 'client_type', row.client_type),
    str(row.primary_contact), str(row.contact_mobile) || str(row.contact_office) || str(row.contact_phone), row.status !== 'active' ? str(row.status) : '',
  ].filter(Boolean).join(', ')
}

/** The one business meant, or what to say when it's none or several */
async function pick(args: Record<string, unknown>, ctx: McpContext): Promise<BusinessMatch | McpToolResult> {
  const kind = kindFrom(args.kind)
  const id = str(args.business_id)
  if (id) {
    if (!UUID_RE.test(id)) return error('That isn\'t a business_id — look the business up with get_business.')
    for (const k of kind ? [kind] : ['trade', 'client'] as const) {
      try {
        return { kind: k, row: await loadBusiness(db(ctx), ctx.tenantId, k, id) }
      } catch (err) {
        if (!(err instanceof BusinessError)) throw err
      }
    }
    return error('No business has that id — look it up with get_business.')
  }
  const name = str(args.name)
  if (name.length < 2) return error('Which business?')
  const found = await findBusinesses(db(ctx), ctx.tenantId, name, kind)
  if (!found.length) return error(`No ${kind ? nounFor(kind) : 'trade, supplier or client'} called "${name}". Try part of the name.`)
  if (found.length === 1) return found[0]
  const more = found.length > MAX_LISTED ? `\n…and ${found.length - MAX_LISTED} more.` : ''
  return {
    text: `${found.length} match "${name}" — which one? Then use its business_id.\n${found.slice(0, MAX_LISTED).map(m => `- ${oneLine(m)}`).join('\n')}${more}`,
    data: { matches: found.slice(0, MAX_LISTED).map(m => ({ business_id: m.row.id, kind: m.kind, name: businessName(m.kind, m.row), trade: m.row.primary_trade ?? null, status: m.row.status ?? null })) },
    isError: true,
  }
}

/** What's on file, by argument name, so it can be read out and changed with the same words */
function details(kind: BusinessKind, row: BusinessRow, withMoney: boolean) {
  const kept = ARG_NAMES.filter(a => {
    const column = ARGS[a][kind]
    return column && (withMoney || !isMoney(column)) && spoken(kind, column, row[column]) !== 'blank'
  })
  return {
    lines: kept.map(a => { const c = ARGS[a][kind]!; return `- ${FIELDS[kind][c].label}: ${spoken(kind, c, row[c])}` }),
    data: Object.fromEntries(kept.map(a => [a, row[ARGS[a][kind]!]])),
  }
}

async function guarded(run: () => Promise<McpToolResult>): Promise<McpToolResult> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof BusinessError) return error(err.message.endsWith('.') ? err.message : `${err.message}.`)
    throw err
  }
}

const WHICH = {
  business_id: { type: 'string', description: 'From get_business, when the name fits several.' },
  kind: { type: 'string', enum: ['trade', 'supplier', 'client'], description: 'Narrows the search. Suppliers are kept with the trades.' },
}

export const getBusinessTool: McpTool = {
  name: 'get_business',
  title: 'Look up a trade, supplier or client',
  description: [
    'Everything on file for a trade, a supplier or a client (customer: insurer, adjuster firm or other): contacts, ABN, trade types, status, notes, a client\'s fees and deadlines, and what they\'re on.',
    'Use it before changing or deleting one. Just after a phone number or email, or a homeowner? find_contact is quicker. Bank details are never given.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { name: text('The business, or its contact person, or part of the name.'), ...WHICH },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args, ctx) {
    const hit = await pick(args, ctx)
    if ('text' in hit) return hit
    const { kind, row } = hit
    const [links, withMoney] = await Promise.all([businessLinks(db(ctx), ctx.tenantId, kind, row.id), seesMoney(ctx)])
    const { lines, data } = details(kind, row, withMoney)
    const name = businessName(kind, row)
    return {
      text: [`${name} (${nounFor(kind)}):`, ...lines, links.length ? `On ${links.join(', ')}.` : 'Not on any records yet.'].join('\n'),
      data: { business_id: row.id, kind, name, ...data, used_on: links },
    }
  },
}

export const addBusinessTool: McpTool = {
  name: 'add_business',
  title: 'Add a trade, supplier or client',
  description: [
    'Adds a trade, a supplier or a client (customer: insurer, adjuster firm or other) to the Trades or Clients page.',
    'A trade needs its trade type; a supplier is a Material Supplier unless trades says otherwise; a client needs client_type. Get at least an email or phone if the user has one.',
    'Read back the name, spelling out the email and phone, and get a clear yes before calling. If one like it is already there it says so and adds nothing: ask whether to change that one, or call again with add_anyway.',
    'Not for homeowners or tenants (update_job_contact, on their job), and not bank details (approved in the app under Bills).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['trade', 'supplier', 'client'] },
      name: text('Business name.'),
      ...DETAIL_SCHEMA,
      add_anyway: { type: 'boolean', description: 'True only once the user has said it\'s a different business from the one already there.' },
    },
    required: ['kind', 'name'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  permission: 'jobs.edit',
  run: (args, ctx) => guarded(async () => {
    const kind = kindFrom(args.kind)
    if (!kind) return error('Is it a trade, a supplier or a client?')
    const values = columnsFrom(kind, args)
    if (isResult(values)) return values
    const noTrades = !Array.isArray(args.trades) || !args.trades.length
    if (args.kind === 'trade' && noTrades) return error('What trade are they?')
    if (args.kind === 'supplier' && noTrades) values.trade_specialties = [SUPPLIER_TRADE]
    if (kind === 'client' && !args.client_type) return error('What kind of client: an insurer, an adjuster firm or other?')
    if (Object.keys(values).some(isMoney) && !await seesMoney(ctx)) return error('You can\'t set fees or margins. Nothing was added.')

    values[kind === 'trade' ? 'business_name' : 'name'] = args.name
    let row: BusinessRow
    try {
      row = await createBusiness(db(ctx), ctx.tenantId, kind, values, { allowDuplicate: args.add_anyway === true })
    } catch (err) {
      if (err instanceof BusinessError && err.code === 'duplicate') return error(`${err.message}. Nothing was added. Change that one, or add this as a separate business?`)
      throw err
    }
    const name = businessName(kind, row)
    const { lines, data } = details(kind, row, true)
    const phone = row.contact_mobile || row.contact_office || row.contact_phone
    const email = kind === 'trade' ? row.contact_email : row.submission_email
    const missing = [email ? '' : 'email', phone ? '' : 'phone number'].filter(Boolean)
    return {
      text: [`Added ${name} as a ${String(args.kind)}.${missing.length ? ` There's no ${missing.join(' or ')} yet.` : ''}`, ...lines].join('\n'),
      data: { business_id: row.id, kind, name, ...data },
    }
  }),
}

export const updateBusinessTool: McpTool = {
  name: 'update_business',
  title: 'Update a trade, supplier or client',
  description: [
    'Changes what\'s on file for a trade, a supplier or a client (customer: insurer, adjuster firm or other). name says which one; new_name renames it.',
    'Give only what changes; put a field in "clear" to blank it. status "inactive" retires one that\'s no longer used.',
    'Read back the business and each change (spell out an email or phone) and get a clear yes before calling. Pass on any warning.',
    'If new contact details came by email, ask whether the user has checked them with the business. Not for homeowners (update_job_contact) or bank details (approved in the app under Bills).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      name: text('The business as it is now, or part of its name.'), ...WHICH,
      new_name: text('Its new business name.'),
      ...DETAIL_SCHEMA,
      clear: { type: 'array', items: { type: 'string', enum: ARG_NAMES }, description: 'Fields to blank.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'jobs.edit',
  run: (args, ctx) => guarded(async () => {
    const changes: Record<string, unknown> = Object.fromEntries(ARG_NAMES.filter(a => args[a] !== undefined).map(a => [a, args[a]]))
    for (const a of Array.isArray(args.clear) ? args.clear as string[] : []) {
      if (!Object.hasOwn(ARGS, a)) return error(`There's no "${a}" to clear.`)
      if (a in changes) return error(`${a.replace(/_/g, ' ')} is both changed and cleared — which is it?`)
      changes[a] = null
    }
    if (!Object.keys(changes).length && args.new_name === undefined) return error('What should change?')
    const hit = await pick(args, ctx)
    if ('text' in hit) return hit
    const { kind, row } = hit
    const values = columnsFrom(kind, changes)
    if (isResult(values)) return values
    if (args.new_name !== undefined) values[kind === 'trade' ? 'business_name' : 'name'] = args.new_name
    if (Object.keys(values).some(isMoney) && !await seesMoney(ctx)) return error('You can\'t change fees or margins. Nothing was changed.')

    const name = businessName(kind, row)
    const { row: saved, changed, warnings } = await updateBusiness(db(ctx), ctx.tenantId, kind, row.id, values)
    const data = { business_id: row.id, kind, name: businessName(kind, saved), changed, warnings }
    if (!changed.length) return { text: `Nothing to change — ${name} already has that.`, data }
    return {
      text: [
        `Updated ${name}: ${changed.map(c => `${c.label} from ${spoken(kind, c.field, c.from)} to ${spoken(kind, c.field, c.to)}`).join('; ')}.`,
        ...warnings.map(w => `Warning: ${w}`),
      ].join('\n'),
      data,
    }
  }),
}

export const deleteBusinessTool: McpTool = {
  name: 'delete_business',
  title: 'Delete a trade, supplier or client',
  description: [
    'Deletes a trade, a supplier or a client for good — for one added by mistake or twice. One that\'s on any job, work order, invoice or payment can\'t be deleted: offer update_business with status "inactive" instead, which is also right for one that\'s just no longer used.',
    'Look it up with get_business first, say its name, trade or type and what it\'s on, say it can\'t be undone, and get a clear yes. One business per call.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { business_id: text('From get_business.'), name: text('Its name as get_business gave it, to be sure it\'s the right one.') },
    required: ['business_id', 'name'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  permission: 'records.delete',
  run: (args, ctx) => guarded(async () => {
    if (!str(args.business_id) || !str(args.name)) return error('Look the business up with get_business first, for its id and name.')
    const hit = await pick({ business_id: args.business_id }, ctx)
    if ('text' in hit) return hit
    const { kind, row } = hit
    const name = businessName(kind, row)
    if (name.toLowerCase() !== str(args.name).toLowerCase()) return error(`That id is ${name}, not ${str(args.name)}. Nothing was deleted — look it up again.`)
    await deleteBusiness(db(ctx), ctx.tenantId, kind, row.id)
    // Kept in the activity log, so it can be added again
    const { lines } = details(kind, row, await seesMoney(ctx))
    return { text: [`Deleted ${name} (${nounFor(kind)}). It had:`, ...lines].join('\n'), data: { business_id: row.id, kind, name, deleted: true } }
  }),
}
