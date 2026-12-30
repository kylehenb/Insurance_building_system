import type { SupabaseClient } from '@supabase/supabase-js'

// The businesses IRC deals with (tech spec §4.13, §4.2, §10b): trades and
// suppliers (the trades table — a supplier is one whose trade type is
// "Material Supplier" and the like) and clients (insurers, adjuster firms and
// other customers). The one way they're added, changed and deleted: the
// Trades and Clients pages (via /api/directory) and the voice tools
// add_business / update_business / delete_business. The caller checks
// jobs.edit, or records.delete to delete.
//
// Not here: bank details (lib/bills/bank-changes.ts — approved on their own
// screen) and homeowners, who are contacts on their job (lib/jobs/details.ts).

export class BusinessError extends Error {
  constructor(message: string, public readonly status: 400 | 404 | 409 = 400, public readonly code?: 'duplicate' | 'in_use') {
    super(message)
    this.name = 'BusinessError'
  }
}

export type BusinessKind = 'trade' | 'client'
export const isBusinessKind = (v: unknown): v is BusinessKind => v === 'trade' || v === 'client'

type FieldKind = 'name' | 'text' | 'long' | 'abn' | 'emails' | 'phone' | 'money' | 'percent' | 'number' | 'count' | 'flag' | 'choice' | 'trades' | 'areas' | 'client'
export interface BusinessField { label: string; kind: FieldKind; options?: readonly string[] }

export const STATUSES = ['active', 'inactive'] as const
export const AVAILABILITIES = ['more_capacity', 'maintain_capacity', 'reduce_capacity', 'on_pause'] as const
export const CLIENT_TYPES = ['insurer', 'adjuster_firm', 'other'] as const
/** The trade type a supplier gets when none is said */
export const SUPPLIER_TRADE = 'Material Supplier'

export const TRADE_FIELDS: Record<string, BusinessField> = {
  business_name: { label: 'name', kind: 'name' },
  entity_name: { label: 'entity name', kind: 'text' },
  trade_specialties: { label: 'trades', kind: 'trades' },
  trade_code: { label: 'trade code', kind: 'text' },
  abn: { label: 'ABN', kind: 'abn' },
  primary_contact: { label: 'contact person', kind: 'text' },
  contact_email: { label: 'email', kind: 'emails' },
  // Blank: remittances go to contact_email (lib/bills/runs.ts remittanceTo)
  accounts_email: { label: 'accounts email', kind: 'emails' },
  contact_mobile: { label: 'mobile', kind: 'phone' },
  contact_office: { label: 'office phone', kind: 'phone' },
  address: { label: 'address', kind: 'text' },
  lat: { label: 'latitude', kind: 'number' },
  lng: { label: 'longitude', kind: 'number' },
  can_do_make_safe: { label: 'does make safes', kind: 'flag' },
  makesafe_priority: { label: 'make safe priority', kind: 'count' },
  can_do_reports: { label: 'does reports', kind: 'flag' },
  availability: { label: 'availability', kind: 'choice', options: AVAILABILITIES },
  priority_rank: { label: 'priority', kind: 'choice', options: ['1', '2', '3', '4', '5'] },
  service_area: { label: 'service area', kind: 'areas' },
  gary_opt_out: { label: 'opted out of Gary', kind: 'flag' },
  gary_contact_preference: { label: 'Gary contact preference', kind: 'text' },
  gary_notes: { label: 'notes for Gary', kind: 'long' },
  status: { label: 'status', kind: 'choice', options: STATUSES },
  status_note: { label: 'status note', kind: 'text' },
  notes: { label: 'notes', kind: 'long' },
}

export const CLIENT_FIELDS: Record<string, BusinessField> = {
  name: { label: 'name', kind: 'name' },
  trading_name: { label: 'trading name', kind: 'text' },
  client_type: { label: 'client type', kind: 'choice', options: CLIENT_TYPES },
  parent_id: { label: 'parent client', kind: 'client' },
  abn: { label: 'ABN', kind: 'abn' },
  submission_email: { label: 'email', kind: 'emails' },
  adjuster_submission_email: { label: 'adjuster email', kind: 'emails' },
  contact_phone: { label: 'phone', kind: 'phone' },
  address: { label: 'address', kind: 'text' },
  kpi_contact_hours: { label: 'hours to contact', kind: 'number' },
  kpi_booking_hours: { label: 'hours to book', kind: 'number' },
  kpi_visit_days: { label: 'days to visit', kind: 'number' },
  kpi_report_days: { label: 'days to report', kind: 'number' },
  decision_lapse_days: { label: 'days before an undecided quote lapses', kind: 'count' },
  send_booking_confirmation: { label: 'send booking confirmations', kind: 'flag' },
  bar_amount: { label: 'building assessment report fee', kind: 'money' },
  single_storey_roof_report_amount: { label: 'single storey roof report fee', kind: 'money' },
  double_storey_roof_report_amount: { label: 'double storey roof report fee', kind: 'money' },
  leak_detection_report_amount: { label: 'leak detection report fee', kind: 'money' },
  make_safe_amount: { label: 'make safe fee', kind: 'money' },
  travel_allowance_outside_service_area: { label: 'travel allowance outside the service area', kind: 'money' },
  builders_margin_pct: { label: 'builder\'s margin', kind: 'percent' },
  status: { label: 'status', kind: 'choice', options: STATUSES },
  notes: { label: 'notes', kind: 'long' },
}

export const FIELDS: Record<BusinessKind, Record<string, BusinessField>> = { trade: TRADE_FIELDS, client: CLIENT_FIELDS }
const TABLE = { trade: 'trades', client: 'clients' } as const
const NAME_COLUMN = { trade: 'business_name', client: 'name' } as const

/** What a new one starts with, as the pages' Add form does */
const DEFAULTS: Record<BusinessKind, Record<string, unknown>> = {
  trade: { status: 'active', availability: 'maintain_capacity', priority_rank: 3, service_area: ['30kms radius'], can_do_make_safe: false, can_do_reports: false, gary_opt_out: false },
  client: { status: 'active', client_type: 'insurer', kpi_contact_hours: 2, kpi_booking_hours: 24, kpi_visit_days: 2, kpi_report_days: 4, decision_lapse_days: 180, send_booking_confirmation: false },
}

export type BusinessRow = Record<string, unknown> & { id: string }
export interface BusinessChange { field: string; label: string; from: unknown; to: unknown }

export const businessName = (kind: BusinessKind, row: Record<string, unknown>): string =>
  [row[NAME_COLUMN[kind]], row.entity_name, row.trading_name, row.primary_contact].find((v): v is string => typeof v === 'string' && !!v.trim())?.trim() ?? 'Unnamed business'

// ── Values ──

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '')
const isBlank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length)

/** The ABN's own check digits: catches a number misheard or mistyped */
export function validAbn(value: string): boolean {
  const d = digits(value)
  if (d.length !== 11) return false
  const weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19]
  return [...d].reduce((sum, c, i) => sum + (Number(c) - (i === 0 ? 1 : 0)) * weights[i], 0) % 89 === 0
}

function clean({ label, kind, options }: BusinessField, value: unknown): unknown {
  if (isBlank(value)) {
    if (kind === 'name') throw new BusinessError('A business needs a name')
    if (kind === 'choice' || kind === 'flag') throw new BusinessError(`The ${label} can't be blank`)
    return null
  }
  switch (kind) {
    case 'abn': {
      if (!validAbn(String(value))) throw new BusinessError(`"${String(value).trim()}" isn't a valid ABN — check the number (11 digits)`)
      return digits(value)
    }
    case 'emails': {
      const list = String(value).split(/[,;]/).map(s => s.trim()).filter(Boolean)
      const bad = list.find(e => !EMAIL.test(e))
      if (bad || !list.length) throw new BusinessError(`"${bad ?? value}" isn't an email address`)
      return list.map(e => e.toLowerCase()).join(', ')
    }
    // Kept as written: some carry a name or "after hours" beside the number
    case 'phone': {
      const s = String(value).trim().slice(0, 100)
      if (digits(s).length < 6) throw new BusinessError(`"${s}" isn't a phone number`)
      return s
    }
    case 'money': case 'percent': case 'number': case 'count': {
      const n = typeof value === 'number' ? value : Number(String(value).replace(/[$,%\s]/g, ''))
      const coordinate = label === 'latitude' || label === 'longitude'
      if (!Number.isFinite(n) || (n < 0 && !coordinate) || (kind === 'percent' && n > 100) || (kind === 'count' && !Number.isInteger(n))) {
        throw new BusinessError(`The ${label} must be ${kind === 'percent' ? 'a percentage from 0 to 100' : kind === 'count' ? 'a whole number' : 'a number'}`)
      }
      return kind === 'money' ? Math.round(n * 100) / 100 : n
    }
    case 'flag':
      if (typeof value !== 'boolean') throw new BusinessError(`"${label}" is yes or no`)
      return value
    case 'choice': {
      const s = String(value).trim().toLowerCase()
      if (!options!.includes(s)) throw new BusinessError(`The ${label} is one of: ${options!.join(', ')}`)
      return options!.every(o => /^\d+$/.test(o)) ? Number(s) : s
    }
    case 'trades': case 'areas': {
      if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw new BusinessError(`The ${label} must be a list`)
      const list = [...new Set((value as string[]).map(v => v.trim()).filter(Boolean))]
      return list.length ? list : null
    }
    case 'client':
      return String(value).trim()
    default:
      return String(value).trim().slice(0, kind === 'long' ? 4000 : 300)
  }
}

const same = (a: unknown, b: unknown) =>
  (isBlank(a) && isBlank(b)) || JSON.stringify(a) === JSON.stringify(b) || (typeof a !== 'object' && typeof b !== 'object' && !isBlank(a) && !isBlank(b) && String(a) === String(b))

const squash = (v: unknown) => String(v ?? '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '')
/** A name to compare by: no "Pty Ltd", spaces or punctuation */
const nameKey = (v: unknown) => squash(String(v ?? '').replace(/\b(pty|ltd|limited)\b\.?/gi, ''))

/** Trade types as the office spells them: the Trade Types list, then those in use on the Trades page */
async function matchTrades(db: SupabaseClient, tenantId: string, wanted: string[], rows: BusinessRow[]): Promise<string[]> {
  const { data, error } = await db.from('trade_type_sequence').select('trade_type').eq('tenant_id', tenantId)
  if (error) throw new Error(`Could not read the trade types: ${error.message}`)
  const listed = (data ?? []).map(r => r.trade_type as string)
  const used = rows.flatMap(r => [r.primary_trade, ...(Array.isArray(r.trade_specialties) ? r.trade_specialties : [])]).filter((t): t is string => typeof t === 'string' && !!t)
  const known = [...new Set([...listed, ...used, SUPPLIER_TRADE])]
  return [...new Set(wanted.map(w => {
    const hit = known.find(k => k === w) ?? known.find(k => squash(k) === squash(w))
    if (!hit) throw new BusinessError(`"${w}" isn't a trade type. They are: ${known.sort().join(', ')}. A new one is added on the Trades page → Trade Types.`)
    return hit
  }))]
}

// ── Reading ──

const PAGE = 1000

async function allRows(db: SupabaseClient, tenantId: string, kind: BusinessKind): Promise<BusinessRow[]> {
  const out: BusinessRow[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await db.from(TABLE[kind]).select('*').eq('tenant_id', tenantId).order('id').range(from, from + PAGE - 1)
    if (error) throw new Error(`Could not read the ${TABLE[kind]}: ${error.message}`)
    out.push(...((data ?? []) as BusinessRow[]))
    if ((data ?? []).length < PAGE) return out
  }
}

export async function loadBusiness(db: SupabaseClient, tenantId: string, kind: BusinessKind, id: string): Promise<BusinessRow> {
  const { data, error } = await db.from(TABLE[kind]).select('*').eq('tenant_id', tenantId).eq('id', id).maybeSingle()
  if (error) throw new Error(`Could not read the ${kind}: ${error.message}`)
  if (!data) throw new BusinessError(`That ${kind} wasn't found`, 404)
  return data as BusinessRow
}

export interface BusinessMatch { kind: BusinessKind; row: BusinessRow }

/** Businesses by name (or contact person): those called exactly that, else those with it in the name */
export async function findBusinesses(db: SupabaseClient, tenantId: string, name: string, kind?: BusinessKind): Promise<BusinessMatch[]> {
  const key = nameKey(name)
  if (key.length < 2) return []
  const kinds: BusinessKind[] = kind ? [kind] : ['trade', 'client']
  const all = (await Promise.all(kinds.map(async k => (await allRows(db, tenantId, k)).map(row => ({ kind: k, row }))))).flat()
  const names = ({ kind: k, row }: BusinessMatch) => [row[NAME_COLUMN[k]], row.entity_name, row.trading_name].map(nameKey).filter(Boolean)
  const exact = all.filter(m => names(m).includes(key))
  if (exact.length) return exact
  return all.filter(m => [...names(m), nameKey(m.row.primary_contact)].some(n => n.includes(key)))
}

// What each is on. These records keep their business, so one that's on any can't be deleted.
const LINKS: Record<BusinessKind, { table: string; column: string; one: string; many: string }[]> = {
  trade: [
    { table: 'work_orders', column: 'trade_id', one: 'work order', many: 'work orders' },
    { table: 'bills', column: 'trade_id', one: 'incoming invoice', many: 'incoming invoices' },
    { table: 'invoices', column: 'trade_id', one: 'invoice', many: 'invoices' },
    { table: 'payment_run_lines', column: 'trade_id', one: 'payment', many: 'payments' },
    { table: 'supplier_statements', column: 'trade_id', one: 'statement', many: 'statements' },
    { table: 'trade_bank_changes', column: 'trade_id', one: 'bank detail record', many: 'bank detail records' },
  ],
  client: [
    { table: 'jobs', column: 'client_id', one: 'job', many: 'jobs' },
    { table: 'insurer_orders', column: 'client_id', one: 'insurer order', many: 'insurer orders' },
    { table: 'clients', column: 'parent_id', one: 'client under it', many: 'clients under it' },
    { table: 'email_templates', column: 'client_id', one: 'email template', many: 'email templates' },
    { table: 'scope_library_overrides', column: 'insurer_id', one: 'price book override', many: 'price book overrides' },
    { table: 'photos', column: 'client_id', one: 'photo', many: 'photos' },
  ],
}

/** What the business is on, in words, e.g. ["12 work orders", "1 payment"]; empty when it can be deleted */
export async function businessLinks(db: SupabaseClient, tenantId: string, kind: BusinessKind, id: string): Promise<string[]> {
  const counts = await Promise.all(LINKS[kind].map(async l => {
    const { count, error } = await db.from(l.table).select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq(l.column, id)
    // Never "nothing there" because it couldn't be read
    if (error || count === null) throw new Error(`Could not check the ${l.many}: ${error?.message ?? 'no count'}`)
    return count ? `${count} ${count === 1 ? l.one : l.many}` : null
  }))
  return counts.filter((c): c is string => !!c)
}

// ── Writing ──

/** Values ready to save, unknown fields refused */
function cleanAll(kind: BusinessKind, values: Record<string, unknown>): Record<string, unknown> {
  const fields = FIELDS[kind]
  return Object.fromEntries(Object.entries(values).map(([k, v]) => {
    if (!Object.hasOwn(fields, k)) throw new BusinessError(`A ${kind} has no "${k}"`)
    return [k, clean(fields[k], v)]
  }))
}

async function checkParent(db: SupabaseClient, tenantId: string, parentId: unknown, ownId?: string) {
  if (!parentId) return
  if (parentId === ownId) throw new BusinessError('A client can\'t be its own parent')
  await loadBusiness(db, tenantId, 'client', String(parentId))
}

/** Adds a business. One that looks like it's already there is refused (409, 'duplicate') unless allowDuplicate. */
export async function createBusiness(
  db: SupabaseClient, tenantId: string, kind: BusinessKind, values: Record<string, unknown>, { allowDuplicate = false }: { allowDuplicate?: boolean } = {},
): Promise<BusinessRow> {
  const cleaned = cleanAll(kind, Object.fromEntries(Object.entries(values).filter(([, v]) => !isBlank(v))))
  if (!cleaned[NAME_COLUMN[kind]]) throw new BusinessError('A business needs a name')
  const rows = await allRows(db, tenantId, kind)

  if (!allowDuplicate) {
    const keys = [cleaned[NAME_COLUMN[kind]], cleaned.entity_name, cleaned.trading_name].map(nameKey).filter(Boolean)
    const emailColumn = kind === 'trade' ? 'contact_email' : 'submission_email'
    const emails = String(cleaned[emailColumn] ?? '').split(', ').filter(Boolean)
    for (const r of rows) {
      const why = [r[NAME_COLUMN[kind]], r.entity_name, r.trading_name].map(nameKey).some(n => n && keys.includes(n)) ? 'the same name'
        : cleaned.abn && digits(r.abn) === cleaned.abn ? 'the same ABN'
        : emails.some(e => String(r[emailColumn] ?? '').toLowerCase().split(/[,;\s]+/).includes(e)) ? 'the same email' : null
      if (why) throw new BusinessError(`${businessName(kind, r)} is already there with ${why}${r.status === 'inactive' ? ' (it\'s inactive)' : ''}`, 409, 'duplicate')
    }
  }
  if (kind === 'client') await checkParent(db, tenantId, cleaned.parent_id)
  if (kind === 'trade' && cleaned.trade_specialties) {
    cleaned.trade_specialties = await matchTrades(db, tenantId, cleaned.trade_specialties as string[], rows)
    cleaned.primary_trade = (cleaned.trade_specialties as string[])[0]
  }
  const { data, error } = await db.from(TABLE[kind]).insert({ ...DEFAULTS[kind], ...cleaned, tenant_id: tenantId }).select('*').single()
  if (error || !data) throw new Error(`Could not add the ${kind}: ${error?.message ?? 'nothing saved'}`)
  return data as BusinessRow
}

/**
 * Changes a business: only the fields given, each checked before anything is
 * saved ('' or null blanks one). A value that's already there is left alone,
 * so an old one that wouldn't pass today's checks doesn't stop a save.
 * Returns what changed, and warnings to pass on.
 */
export async function updateBusiness(
  db: SupabaseClient, tenantId: string, kind: BusinessKind, id: string, values: Record<string, unknown>,
): Promise<{ row: BusinessRow; changed: BusinessChange[]; warnings: string[] }> {
  const row = await loadBusiness(db, tenantId, kind, id)
  const cleaned = cleanAll(kind, Object.fromEntries(Object.entries(values).filter(([k, v]) => !Object.hasOwn(FIELDS[kind], k) || !same(row[k], v))))
  if (cleaned.trade_specialties) cleaned.trade_specialties = await matchTrades(db, tenantId, cleaned.trade_specialties as string[], await allRows(db, tenantId, 'trade'))
  if (kind === 'client') await checkParent(db, tenantId, cleaned.parent_id, id)

  const changed: BusinessChange[] = Object.entries(cleaned).filter(([k, v]) => !same(row[k], v))
    .map(([k, v]) => ({ field: k, label: FIELDS[kind][k].label, from: row[k] ?? null, to: v }))
  if (!changed.length) return { row, changed, warnings: [] }

  const patch: Record<string, unknown> = Object.fromEntries(changed.map(c => [c.field, c.to]))
  if ('trade_specialties' in patch) patch.primary_trade = (patch.trade_specialties as string[] | null)?.[0] ?? null
  // The map position was the old address's
  if (kind === 'trade' && 'address' in patch && !('lat' in patch) && !('lng' in patch)) Object.assign(patch, { lat: null, lng: null })

  const { data, error } = await db.from(TABLE[kind]).update(patch).eq('tenant_id', tenantId).eq('id', id).select('*').maybeSingle()
  if (error) throw new Error(`Could not save the ${kind}: ${error.message}`)
  if (!data) throw new BusinessError(`That ${kind} wasn't found`, 404)
  return { row: data as BusinessRow, changed, warnings: await changeWarnings(db, tenantId, kind, id, changed) }
}

async function changeWarnings(db: SupabaseClient, tenantId: string, kind: BusinessKind, id: string, changed: BusinessChange[]): Promise<string[]> {
  const out: string[] = []
  const contact = changed.filter(c => ['contact_mobile', 'contact_office', 'contact_email', 'accounts_email'].includes(c.field))
  if (kind === 'trade' && contact.length) {
    // New contact details, then new bank details "confirmed" on them, is how the invoice scam works
    const { count } = await db.from('trade_bank_changes').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('trade_id', id).eq('status', 'pending')
    if (count) {
      const old = contact.filter(c => !c.field.endsWith('_email') && c.from).map(c => c.from)
      out.push(`Bank details for this business are waiting for approval. Confirm them on the number that was on file before this change${old.length ? ` (${old.join(' or ')})` : ''}, not a new one.`)
    }
  }
  const renamed = kind === 'client' && changed.find(c => c.field === 'name')
  if (renamed) {
    const { count } = await db.from('jobs').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('insurer', renamed.from)
    if (count) out.push(`${count} job${count === 1 ? ' still says' : 's still say'} "${renamed.from}" as the insurer; the name on a job is changed on the job.`)
  }
  return out
}

/** Deletes a business that isn't on anything; one that is, is refused (409, 'in_use') — make it inactive instead. */
export async function deleteBusiness(db: SupabaseClient, tenantId: string, kind: BusinessKind, id: string): Promise<BusinessRow> {
  const row = await loadBusiness(db, tenantId, kind, id)
  const inUse = (on: string) => new BusinessError(`${businessName(kind, row)} can't be deleted: it's on ${on}. Make it inactive instead, which keeps those records.`, 409, 'in_use')
  const links = await businessLinks(db, tenantId, kind, id)
  if (links.length) throw inUse(links.join(', '))
  const { error } = await db.from(TABLE[kind]).delete().eq('tenant_id', tenantId).eq('id', id)
  // The database's own check: something was linked in the meantime
  if (error?.code === '23503') throw inUse('other records')
  if (error) throw new Error(`Could not delete the ${kind}: ${error.message}`)
  return row
}
