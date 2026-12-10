import type { Database } from '@/lib/supabase/database.types'

type ScopeItemRow = Database['public']['Tables']['scope_items']['Row']

// Which work order a quote line belongs to — shared by the Work Orders tab
// (client), the work order PDF / print page and the voice connector (server).
//
// Work orders belong to the job, not to a quote. A quote line belongs to a
// work order only when it has been placed on it (scope_items.
// assigned_work_order_id), so one work order can hold lines from several
// approved quotes, and a later quote's lines never slip onto a work order
// that has already been sent. Lines are placed by the rule in
// lib/work-orders/placement.ts (approving a quote, Sync from quote) or by
// hand on the tab. See supabase/migrations/20261210_work_orders_per_job.sql.

export function resolveOwnedScopeItems(wo: { id: string }, allScopeItems: ScopeItemRow[]): ScopeItemRow[] {
  return allScopeItems.filter(si => si.assigned_work_order_id === wo.id)
}

/** A line that should be on a work order: has a trade and wasn't declined by the insurer. */
export function isWorkOrderLine(si: Pick<ScopeItemRow, 'trade' | 'approval_status'>): boolean {
  return !!si.trade?.trim() && si.approval_status !== 'declined'
}

/**
 * Lines of the given (approved) quotes' items that are on no work order yet.
 * Pass only items from approved, active quote versions.
 */
export function getUnallocatedScopeItems(scopeItems: ScopeItemRow[]): ScopeItemRow[] {
  return scopeItems.filter(si => isWorkOrderLine(si) && !si.assigned_work_order_id)
}
