import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { isApprovedItem } from '@/lib/quotes/approved'
import { isWorkOrderLine } from '@/lib/work-orders/scope-item-ownership'

// Placing approved quote lines on work orders. Work orders belong to the job;
// a quote is only where their lines come from. The one rule, used when a
// quote is approved, by Sync from quote (tab and voice), and offered on the
// tab for lines still unallocated:
//
//   For each trade with approved lines not yet on a work order —
//   - one UNSENT work order for that trade on the job → the lines go on it
//     (two quotes approved before anything is sent end up on one work order);
//   - none, or only SENT ones → a new work order (a sent work order is locked:
//     later work for that trade is always a separate work order, noted as
//     following the last one sent);
//   - two or more unsent ones → left unallocated for the office to choose.
//
// Make safes never take quote lines. Declined lines are never placed.

type Client = SupabaseClient<Database>
type WorkOrder = Database['public']['Tables']['work_orders']['Row']
type Trade = Database['public']['Tables']['trades']['Row']

export const APPROVED_QUOTE_STATUSES = ['approved', 'partially_approved']

// ─── The rule (pure, so the tab, the server and tests share it) ──────────────

export interface PlacementWorkOrder {
  id: string
  /** The trade type it covers: trade_name, else the contractor's primary trade */
  tradeLabel: string | null
  sent: boolean
  workType: string | null
  status: string | null
  createdAt: string | null
}

export interface PlacementLine {
  id: string
  trade: string
  quote_id: string
}

export interface PlacementPlan {
  /** Lines going onto a trade's one unsent work order */
  addToExisting: Array<{ workOrderId: string; trade: string; itemIds: string[] }>
  /** Trades with no unsent work order: a new one, after the last one sent (if any) */
  createNew: Array<{ trade: string; itemIds: string[]; quoteId: string; followsWorkOrderId: string | null }>
  /** Trades with several unsent work orders: the office picks */
  needsChoice: Array<{ trade: string; itemIds: string[]; workOrderIds: string[] }>
}

const tradeKey = (s: string | null | undefined) => (s ?? '').trim().toLowerCase()

/** A work order that new lines for its trade may still go on: not sent, not a make safe, not cancelled. */
export function isOpenForLines(wo: Pick<PlacementWorkOrder, 'sent' | 'workType' | 'status'>): boolean {
  return !wo.sent && wo.workType !== 'make_safe' && wo.status !== 'cancelled'
}

export function planPlacement(lines: PlacementLine[], workOrders: PlacementWorkOrder[]): PlacementPlan {
  const plan: PlacementPlan = { addToExisting: [], createNew: [], needsChoice: [] }

  const byTrade = new Map<string, { trade: string; lines: PlacementLine[] }>()
  for (const line of lines) {
    const key = tradeKey(line.trade)
    if (!key) continue
    const group = byTrade.get(key) ?? { trade: line.trade.trim(), lines: [] }
    group.lines.push(line)
    byTrade.set(key, group)
  }

  const byCreated = (a: PlacementWorkOrder, b: PlacementWorkOrder) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '')

  for (const [key, { trade, lines: tradeLines }] of byTrade) {
    const forTrade = workOrders.filter(wo => tradeKey(wo.tradeLabel) === key && wo.workType !== 'make_safe' && wo.status !== 'cancelled')
    const open = forTrade.filter(isOpenForLines)
    const itemIds = tradeLines.map(l => l.id)

    if (open.length === 1) {
      plan.addToExisting.push({ workOrderId: open[0].id, trade, itemIds })
    } else if (open.length > 1) {
      plan.needsChoice.push({ trade, itemIds, workOrderIds: [...open].sort(byCreated).map(wo => wo.id) })
    } else {
      const lastSent = forTrade.filter(wo => wo.sent).sort(byCreated).at(-1) ?? null
      plan.createNew.push({ trade, itemIds, quoteId: tradeLines[0].quote_id, followsWorkOrderId: lastSent?.id ?? null })
    }
  }
  return plan
}

// ─── Notes: which work order a later one follows ─────────────────────────────

/** The sent work order (same trade) a later work order was made after, kept in its notes JSON. */
export function getFollowsWorkOrderId(notes: string | null): string | null {
  if (!notes) return null
  try {
    const v = (JSON.parse(notes) as Record<string, unknown>).follows_work_order_id
    return typeof v === 'string' ? v : null
  } catch { return null }
}

export function mergeFollowsWorkOrderId(notes: string | null, workOrderId: string | null): string {
  let parsed: Record<string, unknown> = {}
  if (notes) { try { parsed = JSON.parse(notes) as Record<string, unknown> } catch { /* ignore */ } }
  return JSON.stringify({ ...parsed, follows_work_order_id: workOrderId })
}

// ─── Doing it ────────────────────────────────────────────────────────────────

export class PlacementError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'PlacementError'
  }
}

/** Sent = "Send & Lock" has moved Gary off not_started (as woIsSent on the tab) */
const isSent = (wo: Pick<WorkOrder, 'gary_state'>) => {
  const state = wo.gary_state?.trim()
  return !!state && state !== 'not_started'
}

export interface PlacementResult {
  workOrdersCreated: WorkOrder[]
  addedToExisting: Array<{ workOrder: WorkOrder; trade: string; itemCount: number }>
  needsChoice: Array<{ trade: string; itemCount: number; workOrderRefs: string[] }>
  /** Trades with approved lines on the job's approved quotes */
  tradesInQuotes: string[]
  message: string
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * Lines the insurer has since declined (a quote approved in full, then only in
 * part) come off work orders that haven't been sent. A sent one is left as the
 * trade has it.
 */
async function takeDeclinedLinesOff(supabase: Client, tenantId: string, quoteIds: string[], woById: Map<string, WorkOrder>) {
  const { data: declined, error } = await supabase
    .from('scope_items').select('id, assigned_work_order_id, estimated_hours')
    .eq('tenant_id', tenantId).in('quote_id', quoteIds).eq('approval_status', 'declined').not('assigned_work_order_id', 'is', null)
  if (error) throw new PlacementError(error.message, 500)
  for (const wo of woById.values()) {
    const off = (declined ?? []).filter(i => i.assigned_work_order_id === wo.id)
    if (!off.length || isSent(wo)) continue
    const { error: offError } = await supabase
      .from('scope_items').update({ assigned_work_order_id: null }).in('id', off.map(i => i.id)).eq('tenant_id', tenantId)
    if (offError) throw new PlacementError(offError.message, 500)
    const hours = off.reduce((s, i) => s + (i.estimated_hours ?? 0), 0)
    if (hours > 0 && wo.estimated_hours) {
      wo.estimated_hours = Math.max(0, wo.estimated_hours - hours)
      await supabase.from('work_orders').update({ estimated_hours: wo.estimated_hours }).eq('id', wo.id).eq('tenant_id', tenantId)
    }
  }
}

/**
 * Puts every approved line on the job that isn't on a work order yet onto
 * one, by the rule above. `placeNew` puts new work orders in the schedule
 * (Sync from quote); approving a quote leaves them unplaced. Nothing is sent.
 */
export async function placeApprovedQuoteLines(
  supabase: Client,
  tenantId: string,
  jobId: string,
  opts: { placeNew: boolean },
): Promise<PlacementResult> {
  const { data: quotes, error: quotesError } = await supabase
    .from('quotes').select('id, created_at, status')
    .eq('job_id', jobId).eq('tenant_id', tenantId).in('status', APPROVED_QUOTE_STATUSES).eq('is_active_version', true)
    .order('created_at', { ascending: true })
  if (quotesError) throw new PlacementError(quotesError.message, 500)
  if (!quotes?.length) throw new PlacementError('No approved quote found for this job', 404)
  const quoteOrder = new Map(quotes.map((q, i) => [q.id, i]))

  const { data: allItems, error: itemsError } = await supabase
    .from('scope_items').select('*').eq('tenant_id', tenantId).in('quote_id', quotes.map(q => q.id))
    .or('approval_status.is.null,approval_status.neq.declined')
  if (itemsError) throw new PlacementError(itemsError.message, 500)
  const quoteById = new Map(quotes.map(q => [q.id, q]))
  const approvedLines = (allItems ?? []).filter(i => isWorkOrderLine(i) && isApprovedItem(quoteById.get(i.quote_id)!, i))
  const tradesInQuotes = [...new Map(approvedLines.map(i => [tradeKey(i.trade), i.trade!.trim()])).values()]
  const lines = approvedLines
    .filter(i => !i.assigned_work_order_id)
    .sort((a, b) => (quoteOrder.get(a.quote_id)! - quoteOrder.get(b.quote_id)!) || ((a.sort_order ?? 0) - (b.sort_order ?? 0)))

  const [{ data: existing, error: woError }, { data: allTrades }, { data: tradeSequence }] = await Promise.all([
    supabase.from('work_orders').select('*').eq('job_id', jobId).eq('tenant_id', tenantId),
    supabase.from('trades').select('*').eq('tenant_id', tenantId),
    supabase.from('trade_type_sequence').select('*').eq('tenant_id', tenantId),
  ])
  if (woError) throw new PlacementError(woError.message, 500)

  // Orphans (no trade_id and no trade_name) from old sync code are invisible to the UI: remove them
  const orphanIds = (existing ?? []).filter(wo => wo.trade_id === null && !wo.trade_name && wo.work_type !== 'make_safe').map(wo => wo.id)
  if (orphanIds.length) {
    await supabase.from('work_order_visits').delete().in('work_order_id', orphanIds).eq('tenant_id', tenantId)
    await supabase.from('work_orders').delete().in('id', orphanIds).eq('tenant_id', tenantId)
  }
  const workOrders = (existing ?? []).filter(wo => !orphanIds.includes(wo.id))
  const woById = new Map(workOrders.map(wo => [wo.id, wo]))
  await takeDeclinedLinesOff(supabase, tenantId, quotes.map(q => q.id), woById)

  const tradesById = new Map((allTrades ?? []).map(t => [t.id, t]))
  const labelFor = (wo: WorkOrder) => wo.trade_name ?? (wo.trade_id ? tradesById.get(wo.trade_id)?.primary_trade ?? null : null)

  const plan = planPlacement(
    lines.map(i => ({ id: i.id, trade: i.trade!, quote_id: i.quote_id })),
    workOrders.map(wo => ({ id: wo.id, tradeLabel: labelFor(wo), sent: isSent(wo), workType: wo.work_type, status: wo.status, createdAt: wo.created_at })),
  )
  const itemsById = new Map(lines.map(i => [i.id, i]))
  const hoursOf = (ids: string[]) => ids.reduce((s, id) => s + (itemsById.get(id)?.estimated_hours ?? 0), 0)

  async function assign(itemIds: string[], workOrderId: string) {
    const { error } = await supabase
      .from('scope_items').update({ assigned_work_order_id: workOrderId })
      .in('id', itemIds).eq('tenant_id', tenantId).is('assigned_work_order_id', null)
    if (error) throw new PlacementError(error.message, 500)
  }

  // Lines onto a trade's unsent work order
  const addedToExisting: PlacementResult['addedToExisting'] = []
  for (const add of plan.addToExisting) {
    const wo = woById.get(add.workOrderId)!
    await assign(add.itemIds, wo.id)
    const extraHours = hoursOf(add.itemIds)
    if (extraHours > 0) {
      await supabase.from('work_orders').update({ estimated_hours: (wo.estimated_hours ?? 0) + extraHours }).eq('id', wo.id).eq('tenant_id', tenantId)
    }
    addedToExisting.push({ workOrder: wo, trade: add.trade, itemCount: add.itemIds.length })
  }

  // New work orders: a contractor on file for the trade (the one already doing
  // the sent work order it follows, if any), with its visits
  const contractorByTrade = new Map<string, string>()
  for (const t of allTrades ?? []) {
    const names = [t.primary_trade, t.business_name, ...((t as Trade & { trade_specialties?: string[] | null }).trade_specialties ?? [])]
    names.forEach((n, i) => {
      const k = tradeKey(n)
      if (k && (i < 2 || !contractorByTrade.has(k))) contractorByTrade.set(k, t.id)
    })
  }
  const visitsByTrade = new Map((tradeSequence ?? []).filter(ts => ts.trade_type).map(ts => [tradeKey(ts.trade_type), ts.typical_visit_count || 1]))

  let sequenceOrder = Math.max(0, ...workOrders.map(wo => wo.sequence_order ?? 0)) + 10
  const workOrdersCreated: WorkOrder[] = []
  for (const make of plan.createNew) {
    const follows = make.followsWorkOrderId ? woById.get(make.followsWorkOrderId) ?? null : null
    const tradeId = follows?.trade_id ?? contractorByTrade.get(tradeKey(make.trade)) ?? null
    const totalVisits = visitsByTrade.get(tradeKey(make.trade)) ?? 1
    const totalHours = hoursOf(make.itemIds)

    const { data: wo, error } = await supabase
      .from('work_orders')
      .insert({
        tenant_id: tenantId, job_id: jobId, quote_id: make.quoteId, trade_id: tradeId, trade_name: make.trade, work_type: 'repair',
        status: 'pending', gary_state: 'not_started', estimated_hours: totalHours, total_visits: totalVisits, current_visit: 1,
        sequence_order: opts.placeNew ? sequenceOrder : null, scope_summary: plural(make.itemIds.length, 'item'),
        notes: follows ? mergeFollowsWorkOrderId(null, follows.id) : null,
      })
      .select('*').single()
    if (error || !wo) {
      console.error(`[Work order placement] Could not create the ${make.trade} work order:`, error)
      continue
    }
    if (opts.placeNew) sequenceOrder += 10
    for (let visit = 1; visit <= totalVisits; visit++) {
      const { error: visitError } = await supabase.from('work_order_visits').insert({
        tenant_id: tenantId, work_order_id: wo.id, job_id: jobId, visit_number: visit, estimated_hours: totalHours / totalVisits, status: 'unscheduled',
      })
      if (visitError) console.error('[Work order placement] Could not create a visit:', visitError)
    }
    await assign(make.itemIds, wo.id)
    workOrdersCreated.push(wo)
  }

  const needsChoice = plan.needsChoice.map(c => ({
    trade: c.trade,
    itemCount: c.itemIds.length,
    workOrderRefs: c.workOrderIds.map(id => woById.get(id)?.work_order_ref ?? id),
  }))

  const parts: string[] = []
  if (workOrdersCreated.length) parts.push(`Created ${plural(workOrdersCreated.length, 'work order')} (${workOrdersCreated.map(w => w.trade_name).join(', ')})`)
  if (addedToExisting.length) parts.push(`added lines to ${plural(addedToExisting.length, 'unsent work order')} (${addedToExisting.map(a => a.trade).join(', ')})`)
  if (needsChoice.length) parts.push(`${needsChoice.map(c => c.trade).join(', ')} ${needsChoice.length === 1 ? 'has' : 'have'} more than one unsent work order — choose which on the Work Orders tab`)
  const message = parts.length
    ? parts.join('; ').replace(/^./, c => c.toUpperCase())
    : `Nothing to do — every approved line across ${plural(tradesInQuotes.length, 'trade')} is already on a work order`

  return { workOrdersCreated, addedToExisting, needsChoice, tradesInQuotes, message }
}
