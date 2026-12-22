import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { isApprovedItem } from '@/lib/quotes/approved'
import { getUnallocatedScopeItems, resolveOwnedScopeItems } from '@/lib/work-orders/scope-item-ownership'
import { APPROVED_QUOTE_STATUSES, PlacementError, placeApprovedQuoteLines, type PlacementResult } from '@/lib/work-orders/placement'
import { woIsSent } from '@/app/dashboard/jobs/[jobId]/work-orders/types'
import { tradeLabelFor } from '@/lib/work-orders/work-order-pdf'
import {
  buildWODisplayItems,
  getAddedItems,
  getDeletedScopeItemIds,
  mergeAddedItem,
  mergeDeletedScopeItemIds,
  mergeItemOverride,
  patchAddedItem,
  removeAddedItem,
  type WODisplayItem,
  type WOItemOverride,
} from '@/app/dashboard/jobs/[jobId]/work-orders/types'

// Creating and changing work orders outside the Work Orders tab: Sync from
// quote (approved lines onto work orders, placement.ts), adding one for a
// trade, changing its trade / contractor / amount, and its line items. A work
// order's items are the quote lines placed on it (from any of the job's
// quotes), with the work order's own changes, additions and removals kept in
// its notes JSON. A sent work order is locked: its items can't be changed — the same
// helpers as the tab (work-orders/types.ts), so the tab, the PDF and these
// agree. Used by the work orders route and the voice connector. The caller
// checks jobs.edit.

type Client = SupabaseClient<Database>
export type WorkOrder = Database['public']['Tables']['work_orders']['Row']
type Trade = Database['public']['Tables']['trades']['Row']

export class WorkOrderEditError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
    this.name = 'WorkOrderEditError'
  }
}

const round2 = (n: number) => Math.round(n * 100) / 100

export type SyncFromQuoteResult = PlacementResult

/**
 * Sync from quote: puts every approved line on the job (all approved quotes)
 * that isn't on a work order yet onto one — the trade's unsent work order if
 * it has one, otherwise a new work order (with its visits, matched to a
 * contractor). Sent work orders are never added to. See placement.ts.
 */
export async function syncWorkOrdersFromQuote(supabase: Client, tenantId: string, jobId: string): Promise<SyncFromQuoteResult> {
  try {
    return await placeApprovedQuoteLines(supabase, tenantId, jobId, { placeNew: true })
  } catch (err) {
    if (err instanceof PlacementError) throw new WorkOrderEditError(err.message, err.status)
    throw err
  }
}

/**
 * A new unplaced work order for a trade type (the tab's "add work order for
 * trade"). It takes that trade's approved lines that aren't on a work order
 * yet, from any of the job's approved quotes.
 */
export async function createWorkOrder(
  supabase: Client,
  tenantId: string,
  input: { jobId: string; tradeName: string; quoteId?: string | null; tradeId?: string | null },
): Promise<WorkOrder> {
  const { data: job } = await supabase.from('jobs').select('id').eq('id', input.jobId).eq('tenant_id', tenantId).maybeSingle()
  if (!job) throw new WorkOrderEditError('Job not found', 404)
  const { data, error } = await supabase
    .from('work_orders')
    .insert({
      tenant_id: tenantId, job_id: input.jobId, quote_id: input.quoteId ?? null, trade_name: input.tradeName, trade_id: input.tradeId ?? null,
      work_type: 'repair', status: 'pending', gary_state: 'not_started', total_visits: 1, current_visit: 1,
    })
    .select('*').single()
  if (error || !data) throw new WorkOrderEditError(error?.message ?? 'Could not create the work order', 500)

  const { data: quotes } = await supabase
    .from('quotes').select('id, status').eq('job_id', input.jobId).eq('tenant_id', tenantId)
    .in('status', APPROVED_QUOTE_STATUSES).eq('is_active_version', true)
  if (quotes?.length) {
    const { data: items } = await supabase
      .from('scope_items').select('*').eq('tenant_id', tenantId).in('quote_id', quotes.map(q => q.id))
      .or('approval_status.is.null,approval_status.neq.declined')
    const wanted = input.tradeName.trim().toLowerCase()
    const quoteById = new Map(quotes.map(q => [q.id, q]))
    const approved = (items ?? []).filter(i => isApprovedItem(quoteById.get(i.quote_id)!, i))
    const ids = getUnallocatedScopeItems(approved).filter(i => i.trade!.trim().toLowerCase() === wanted).map(i => i.id)
    if (ids.length) {
      await supabase.from('scope_items').update({ assigned_work_order_id: data.id })
        .in('id', ids).eq('tenant_id', tenantId).is('assigned_work_order_id', null)
    }
  }
  return data
}

/** What can be changed on a work order itself, as on the tab */
export interface WorkOrderDetailsUpdate {
  /** Trade type label, e.g. "Plasterer" */
  trade_name?: string
  /** The contractor (trades row) doing it */
  trade_id?: string | null
  /** The amount the trade is paid, overriding the items total; null to go back to the items */
  agreed_amount?: number | null
  trade_cost?: number | null
  estimated_hours?: number | null
}

export async function updateWorkOrder(supabase: Client, tenantId: string, workOrderId: string, updates: WorkOrderDetailsUpdate): Promise<WorkOrder> {
  const patch: Database['public']['Tables']['work_orders']['Update'] = {}
  for (const k of ['trade_name', 'trade_id', 'agreed_amount', 'trade_cost', 'estimated_hours'] as const) {
    if (k in updates) (patch as Record<string, unknown>)[k] = updates[k]
  }
  if (patch.trade_id) {
    const { data: trade } = await supabase.from('trades').select('id').eq('id', patch.trade_id).eq('tenant_id', tenantId).maybeSingle()
    if (!trade) throw new WorkOrderEditError('Contractor not found', 404)
  }
  const { data, error } = await supabase
    .from('work_orders').update(patch).eq('id', workOrderId).eq('tenant_id', tenantId).select('*').maybeSingle()
  if (error) throw new WorkOrderEditError(error.message, 500)
  if (!data) throw new WorkOrderEditError('Work order not found', 404)
  return data
}

export interface WorkOrderItems {
  workOrder: WorkOrder
  trade: Trade | null
  tradeLabel: string
  /** The quote's items and the work order's own, with its changes applied (removed ones flagged) */
  items: WODisplayItem[]
  /** Sum of the items not removed */
  itemsTotal: number
}

/** A work order with its items as the tab and PDF show them. */
export async function loadWorkOrderItems(supabase: Client, tenantId: string, workOrderId: string): Promise<WorkOrderItems> {
  const { data: workOrder, error } = await supabase.from('work_orders').select('*').eq('id', workOrderId).eq('tenant_id', tenantId).maybeSingle()
  if (error) throw new WorkOrderEditError(error.message, 500)
  if (!workOrder) throw new WorkOrderEditError('Work order not found', 404)
  const [tradeRes, scopeRes] = await Promise.all([
    workOrder.trade_id
      ? supabase.from('trades').select('*').eq('id', workOrder.trade_id).eq('tenant_id', tenantId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabase.from('scope_items').select('*').eq('assigned_work_order_id', workOrder.id).eq('tenant_id', tenantId).order('sort_order', { ascending: true }),
  ])
  if (tradeRes.error) throw new WorkOrderEditError(tradeRes.error.message, 500)
  if (scopeRes.error) throw new WorkOrderEditError(scopeRes.error.message, 500)
  const trade = tradeRes.data
  const tradeLabel = tradeLabelFor(workOrder, trade)
  const owned = resolveOwnedScopeItems(workOrder, scopeRes.data ?? [])
  const { woDisplayItems, lineItemsTotal } = buildWODisplayItems(owned, workOrder.notes)
  return { workOrder, trade, tradeLabel, items: woDisplayItems, itemsTotal: round2(lineItemsTotal) }
}

export interface WorkOrderItemFields {
  item_description?: string
  room?: string | null
  qty?: number
  rate_labour?: number
  rate_materials?: number
}

/** A sent work order is locked; later work for the trade goes on a new work order. */
function assertUnsent(workOrder: WorkOrder) {
  if (woIsSent(workOrder)) {
    throw new WorkOrderEditError(`${workOrder.work_order_ref ?? 'This work order'} has been sent, so it's locked — put extra work on a new work order, or cancel and correct it on the Work Orders tab`, 409)
  }
}

const lineTotal = (qty: number, rateLabour: number, rateMaterials: number) => round2(qty * (rateLabour + rateMaterials))

async function saveNotes(supabase: Client, tenantId: string, workOrderId: string, notes: string) {
  const { error } = await supabase.from('work_orders').update({ notes }).eq('id', workOrderId).eq('tenant_id', tenantId)
  if (error) throw new WorkOrderEditError(error.message, 500)
}

/** Adds an item to the work order only (the quote is unchanged). Returns its id. */
export async function addWorkOrderItem(supabase: Client, tenantId: string, workOrderId: string, fields: WorkOrderItemFields): Promise<string> {
  if (!fields.item_description) throw new WorkOrderEditError('The item needs a description', 400)
  const { workOrder, tradeLabel } = await loadWorkOrderItems(supabase, tenantId, workOrderId)
  assertUnsent(workOrder)
  const qty = fields.qty ?? 1
  const rateLabour = fields.rate_labour ?? 0
  const rateMaterials = fields.rate_materials ?? 0
  const id = crypto.randomUUID()
  await saveNotes(supabase, tenantId, workOrderId, mergeAddedItem(workOrder.notes, {
    id, item_description: fields.item_description, qty, rate_labour: rateLabour, rate_materials: rateMaterials,
    line_total: lineTotal(qty, rateLabour, rateMaterials), room: fields.room ?? null, trade: tradeLabel || null,
  }))
  return id
}

/**
 * Changes an item for this work order only: an item it added is changed in
 * place; a quote item gets an override (the quote itself is unchanged). A new
 * quantity or rate recalculates its total.
 */
export async function updateWorkOrderItem(
  supabase: Client,
  tenantId: string,
  workOrderId: string,
  itemId: string,
  fields: WorkOrderItemFields,
): Promise<void> {
  const { workOrder, items } = await loadWorkOrderItems(supabase, tenantId, workOrderId)
  assertUnsent(workOrder)
  const item = items.find(i => i.id === itemId)
  if (!item) throw new WorkOrderEditError('Item not found on this work order', 404)

  const qty = fields.qty ?? item.qty
  const rateLabour = fields.rate_labour ?? item.rate_labour
  const rateMaterials = fields.rate_materials ?? item.rate_materials
  const repriced = 'qty' in fields || 'rate_labour' in fields || 'rate_materials' in fields

  let notes: string
  if (item.isAddedInWO) {
    notes = patchAddedItem(workOrder.notes, itemId, {
      ...('item_description' in fields ? { item_description: fields.item_description ?? '' } : {}),
      ...('room' in fields ? { room: fields.room ?? null } : {}),
      ...(repriced ? { qty, rate_labour: rateLabour, rate_materials: rateMaterials, line_total: lineTotal(qty, rateLabour, rateMaterials) } : {}),
    })
  } else {
    // The tab doesn't move quote items between rooms from a work order
    const override: WOItemOverride = {
      ...('item_description' in fields ? { item_description: fields.item_description ?? null } : {}),
      ...(repriced ? { qty, rate_labour: rateLabour, rate_materials: rateMaterials, line_total: lineTotal(qty, rateLabour, rateMaterials) } : {}),
    }
    if (!Object.keys(override).length) throw new WorkOrderEditError('A quote item\'s room can\'t be changed from the work order', 400)
    notes = mergeItemOverride(workOrder.notes, itemId, override)
  }
  await saveNotes(supabase, tenantId, workOrderId, notes)
}

/**
 * Takes an item off the work order: one it added is removed for good; a
 * quote item is marked removed (restoreWorkOrderItem puts it back).
 */
export async function removeWorkOrderItem(supabase: Client, tenantId: string, workOrderId: string, itemId: string): Promise<void> {
  const { workOrder, items } = await loadWorkOrderItems(supabase, tenantId, workOrderId)
  assertUnsent(workOrder)
  if (!items.some(i => i.id === itemId)) throw new WorkOrderEditError('Item not found on this work order', 404)
  const notes = getAddedItems(workOrder.notes).some(a => a.id === itemId)
    ? removeAddedItem(workOrder.notes, itemId)
    : mergeDeletedScopeItemIds(workOrder.notes, [...new Set([...getDeletedScopeItemIds(workOrder.notes), itemId])])
  await saveNotes(supabase, tenantId, workOrderId, notes)
}

/** Puts a removed quote item back on the work order. */
export async function restoreWorkOrderItem(supabase: Client, tenantId: string, workOrderId: string, itemId: string): Promise<void> {
  const { workOrder } = await loadWorkOrderItems(supabase, tenantId, workOrderId)
  assertUnsent(workOrder)
  const deleted = getDeletedScopeItemIds(workOrder.notes)
  if (!deleted.includes(itemId)) throw new WorkOrderEditError('That item wasn\'t removed', 400)
  await saveNotes(supabase, tenantId, workOrderId, mergeDeletedScopeItemIds(workOrder.notes, deleted.filter(id => id !== itemId)))
}
