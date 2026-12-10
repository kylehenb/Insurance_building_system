'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createBrowserClient } from '@supabase/ssr'
import type { Database } from '@/lib/supabase/database.types'
import {
  type WorkOrderWithDetails,
  type WorkOrderRow,
  type QuoteRow,
  type InvoiceRow,
  type TradeRow,
  type WorkOrderVisitRow,
  type ScopeItemRow,
  type WOItemOverride,
  type WOAddedItem,
  getPlacementState,
  getCushionDays,
  mergeCushionDays,
  getDeletedScopeItemIds,
  mergeDeletedScopeItemIds,
  getItemOverrides,
  mergeItemOverride,
  getAddedItems,
  mergeAddedItem,
  patchAddedItem,
  removeAddedItem,
  buildWODisplayItems,
  resolveOwnedScopeItems,
  woIsSent,
} from './types'
import { mergeFollowsWorkOrderId } from '@/lib/work-orders/placement'

export interface WorkOrderMutations {
  placeWorkOrder:    (id: string, seqOrder: number) => Promise<void>
  unplaceWorkOrder:  (id: string) => Promise<void>
  reorderWorkOrders: (orderedIds: string[]) => Promise<void>
  reorderVisits:     (orderedVisitIds: Array<{ workOrderId: string; visitNumber: number }>) => Promise<void>
  sendWorkOrder:     (id: string) => Promise<void>
  sendAllUnsent:     () => Promise<void>
  cancelWorkOrder:   (id: string, notifyTrade?: boolean) => Promise<void>
  updateWorkOrder:   (id: string, updates: Partial<WorkOrderRow> & { cushionDays?: number; lagDays?: number; lagDescription?: string; visits?: Array<{ visit_number: number; scheduled_date?: string; estimated_hours?: number; status?: string }> }) => Promise<void>
  setPredecessor:    (id: string, predecessorId: string | null) => Promise<void>
  setParentWorkOrder: (id: string, parentId: string | null, offsetDays: number) => Promise<void>
  addVisit:          (workOrderId: string) => Promise<void>
  deleteVisit:       (workOrderId: string, visitId: string) => Promise<void>
  addWorkOrder:      (quoteId: string | null, workType: string) => Promise<void>
  // Scope item mutations
  updateScopeItem:     (itemId: string, updates: Partial<ScopeItemRow>) => Promise<void>
  softDeleteScopeItem: (workOrderId: string, scopeItemId: string) => Promise<void>
  createScopeItem:     (quoteId: string, tradeLabel: string, workOrderId: string, data: { item_description: string; room: string | null; qty: number; rate_labour: number; rate_materials: number; line_total: number }) => Promise<string | null>
  claimScopeItem:      (scopeItemId: string, workOrderId: string) => Promise<void>
  /** Puts unallocated lines on an unsent work order */
  placeScopeItems:     (scopeItemIds: string[], workOrderId: string) => Promise<void>
  deleteWorkOrder:     (id: string) => Promise<void>
  /** A new work order for a trade, taking the given unallocated lines (after the trade's last sent work order, if any) */
  addWorkOrderForTrade: (tradeName: string, itemIds: string[]) => Promise<void>
  lockWorkOrder:       (id: string) => Promise<void>
}

export interface WorkOrdersData {
  workOrders: WorkOrderWithDetails[]
  scopeItems: ScopeItemRow[]
  quotes:     QuoteRow[]
  trades:     TradeRow[]
  invoices:   InvoiceRow[]
  isLoading:  boolean
  error:      string | null
  refetch:    () => void
  mutations:  WorkOrderMutations
}

function makeSupabase() {
  return createBrowserClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  )
}

export function useWorkOrders(jobId: string, tenantId: string): WorkOrdersData {
  const supabase   = useRef(makeSupabase()).current
  const fetchCount = useRef(0)

  const [workOrders, setWorkOrders] = useState<WorkOrderWithDetails[]>([])
  const [scopeItems, setScopeItems] = useState<ScopeItemRow[]>([])
  const [quotes,     setQuotes]     = useState<QuoteRow[]>([])
  const [trades,     setTrades]     = useState<TradeRow[]>([])
  const [invoices,   setInvoices]   = useState<InvoiceRow[]>([])
  const [isLoading,  setIsLoading]  = useState(true)
  const [error,      setError]      = useState<string | null>(null)

  // ── Fetch ──────────────────────────────────────────────────────────────────
  const fetchData = useCallback(async () => {
    const fetchId = ++fetchCount.current
    setIsLoading(true)
    setError(null)

    try {
      // work_orders and work_order_visits are fetched via the server API (service client)
      // so that RLS policies on trade_id do not filter out unmatched trade work orders.
      const [
        woApiResult,
        { data: quotesData },
        { data: invoicesData },
        { data: tradesData },
      ] = await Promise.all([
        fetch(`/api/jobs/${jobId}/work-orders?tenantId=${encodeURIComponent(tenantId)}`)
          .then(r => r.json() as Promise<{ workOrders: any[]; visits: any[]; error?: string }>),
        supabase
          .from('quotes')
          .select('*')
          .eq('job_id', jobId)
          .eq('tenant_id', tenantId)
          .eq('is_active_version', true)
          .in('status', ['approved', 'partially_approved'])
          .order('created_at', { ascending: true }),
        supabase
          .from('invoices')
          .select('*')
          .eq('job_id', jobId)
          .eq('tenant_id', tenantId)
          .eq('direction', 'inbound'),
        supabase
          .from('trades')
          .select('*')
          .eq('tenant_id', tenantId)
          .eq('status', 'active')
          .order('makesafe_priority', { ascending: true, nullsFirst: false }),
      ])

      if (fetchId !== fetchCount.current) return
      if (woApiResult.error) { setError(woApiResult.error); return }

      const woData = woApiResult.workOrders ?? []
      const visitsData = woApiResult.visits ?? []

      // Quote lines: every line of the job's approved quotes (some may be
      // unallocated), plus lines placed on this job's work orders from any
      // other quote version — a work order can hold lines from several quotes
      const quoteIds = (quotesData ?? []).map(q => q.id)
      const woIds = (woData ?? []).map((wo: WorkOrderRow) => wo.id)
      const [approvedRes, placedRes] = await Promise.all([
        quoteIds.length > 0
          ? supabase.from('scope_items').select('*').in('quote_id', quoteIds).eq('tenant_id', tenantId)
          : Promise.resolve({ data: [] as ScopeItemRow[] }),
        woIds.length > 0
          ? supabase.from('scope_items').select('*').in('assigned_work_order_id', woIds).eq('tenant_id', tenantId)
          : Promise.resolve({ data: [] as ScopeItemRow[] }),
      ])
      const approvedQuoteItems = approvedRes.data ?? []
      const placedItems = new Map((placedRes.data ?? []).map(si => [si.id, si]))
      for (const si of approvedQuoteItems) placedItems.delete(si.id)
      const allItems = [...approvedQuoteItems, ...placedItems.values()]
        .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))

      if (fetchId !== fetchCount.current) return

      // The approved quotes' lines: the tab's unallocated list reads these
      setScopeItems(approvedQuoteItems)

      // Build lookup maps
      const visitsMap = new Map<string, WorkOrderVisitRow[]>()
      for (const v of visitsData ?? []) {
        const arr = visitsMap.get(v.work_order_id) ?? []
        arr.push(v)
        visitsMap.set(v.work_order_id, arr)
      }

      const tradesMap = new Map<string, TradeRow>()
      for (const t of tradesData ?? []) tradesMap.set(t.id, t)

      const invoicesArr = invoicesData ?? []
      const woInvoiceMap = new Map<string, InvoiceRow>()
      for (const inv of invoicesArr) {
        if (inv.work_order_id) woInvoiceMap.set(inv.work_order_id, inv)
      }


      // Compose WorkOrderWithDetails
      const composed: WorkOrderWithDetails[] = (woData ?? []).map(wo => {
        const trade   = wo.trade_id ? (tradesMap.get(wo.trade_id) ?? null) : null
        const invoice = woInvoiceMap.get(wo.id) ?? null
        const visits  = visitsMap.get(wo.id) ?? []

        // Trade type label: use the stored trade_name (set from scope item trade when WO was
        // created) as the source of truth — it identifies what work this order covers.
        // Fall back to the contractor's primary_trade only if trade_name is absent.
        let tradeTypeLabel = wo.trade_name ?? trade?.primary_trade ?? ''
        if (!tradeTypeLabel) {
          if (wo.work_type === 'make_safe') tradeTypeLabel = 'Make Safe'
        }

        // Quote lines placed on this work order, from any of the job's quotes
        const woScopeItems = resolveOwnedScopeItems(wo, allItems)

        // quotedAllowance = original quote prices, never modified by WO edits
        const quotedAllowance = woScopeItems.reduce((s, si) => s + (si.line_total ?? 0), 0)

        // lineItemsTotal + woDisplayItems = WO-specific (overrides + added items from notes)
        const { woDisplayItems, lineItemsTotal } = buildWODisplayItems(woScopeItems, wo.notes)

        const firstVisit = visits[0]
        const lagDays        = firstVisit?.lag_days_after   ?? 0
        const lagDescription = firstVisit?.lag_description  ?? ''

        return {
          ...wo,
          visits,
          scopeItems:      woScopeItems,
          trade,
          invoice,
          placementState:  getPlacementState(wo, invoicesArr),
          cushionDays:     getCushionDays(wo.notes),
          tradeTypeLabel,
          quotedAllowance,
          lineItemsTotal,
          woDisplayItems,
          lagDays,
          lagDescription,
          parentWorkOrder: null,
          children: [],
        }
      })

      // Populate parent/child relationships
      const woMap = new Map<string, WorkOrderWithDetails>()
      composed.forEach(wo => woMap.set(wo.id, wo))

      composed.forEach(wo => {
        if (wo.parent_work_order_id) {
          const parent = woMap.get(wo.parent_work_order_id)
          if (parent) {
            wo.parentWorkOrder = parent
            parent.children.push(wo)
          }
        }
      })

      setWorkOrders(composed)
      setQuotes(quotesData ?? [])
      setTrades(tradesData ?? [])
      setInvoices(invoicesArr)
    } catch (e) {
      if (fetchId === fetchCount.current) {
        setError(e instanceof Error ? e.message : 'Unknown error')
      }
    } finally {
      if (fetchId === fetchCount.current) setIsLoading(false)
    }
  }, [jobId, tenantId, supabase])

  // ── Initial load ───────────────────────────────────────────────────────────
  // No Realtime subscription here: work_orders / work_order_visits are not enabled
  // in the supabase_realtime publication (confirmed via dashboard), so a postgres_changes
  // channel on them never fires. Data is refreshed via explicit fetchData() calls only —
  // on mount, after every mutation, and via the manual refresh action in WorkOrdersTab.
  useEffect(() => {
    fetchData()
  }, [fetchData])

  // ── Mutations ──────────────────────────────────────────────────────────────
  const mutations: WorkOrderMutations = {
    placeWorkOrder: async (id, seqOrder) => {
      const wo = workOrders.find(w => w.id === id)
      if (!wo) return

      // Set sequence_order on the work order
      await supabase
        .from('work_orders')
        .update({ sequence_order: seqOrder })
        .eq('id', id)
        .eq('tenant_id', tenantId)

      // Set sequence_order on the first visit (or all visits for single-visit work orders)
      if (wo.visits.length > 0) {
        const firstVisit = wo.visits[0]
        await supabase
          .from('work_order_visits')
          .update({ sequence_order: seqOrder })
          .eq('id', firstVisit.id)
          .eq('tenant_id', tenantId)
      }

      fetchData()
    },

    unplaceWorkOrder: async (id) => {
      const wo = workOrders.find(w => w.id === id)
      if (!wo) return

      // Clear sequence_order on the work order
      await supabase
        .from('work_orders')
        .update({ sequence_order: null, predecessor_work_order_id: null })
        .eq('id', id)
        .eq('tenant_id', tenantId)

      // Clear sequence_order on all visits
      if (wo.visits.length > 0) {
        await supabase
          .from('work_order_visits')
          .update({ sequence_order: null })
          .eq('work_order_id', id)
          .eq('tenant_id', tenantId)
      }

      fetchData()
    },

    reorderWorkOrders: async (orderedIds) => {
      const updates = orderedIds.map((id, idx) =>
        supabase
          .from('work_orders')
          .update({ sequence_order: idx + 1 })
          .eq('id', id)
          .eq('tenant_id', tenantId)
      )
      await Promise.all(updates)
      fetchData()
    },

    reorderVisits: async (orderedVisitIds) => {
      // Update sequence_order for each visit
      const updates = orderedVisitIds.map(({ workOrderId, visitNumber }, idx) => {
        // Find the visit ID for this work order and visit number
        const wo = workOrders.find(w => w.id === workOrderId)
        if (!wo) return Promise.resolve()
        const visit = wo.visits.find(v => v.visit_number === visitNumber)
        if (!visit) return Promise.resolve()

        return supabase
          .from('work_order_visits')
          .update({ sequence_order: idx + 1 })
          .eq('id', visit.id)
          .eq('tenant_id', tenantId)
      })
      await Promise.all(updates)
      fetchData()
    },

    sendWorkOrder: async (id) => {
      const wo = workOrders.find(w => w.id === id)
      if (!wo) return
      const newGaryState = wo.predecessor_work_order_id ? 'waiting_on_dependent' : 'waiting_reply'
      await supabase
        .from('work_orders')
        .update({ gary_state: newGaryState })
        .eq('id', id)
        .eq('tenant_id', tenantId)
      await supabase.from('communications').insert({
        tenant_id:    tenantId,
        job_id:       jobId,
        work_order_id: id,
        type:         'portal',
        direction:    'outbound',
        contact_type: 'trade',
        content:      'Work order issued',
      })
      fetchData()
    },

    sendAllUnsent: async () => {
      const toSend = workOrders.filter(
        w => woIsPlaced(w) && !woIsSent(w) && w.placementState !== 'placed_complete'
      )
      await Promise.all(
        toSend.map(async wo => {
          const newGaryState = wo.predecessor_work_order_id ? 'waiting_on_dependent' : 'waiting_reply'
          await supabase
            .from('work_orders')
            .update({ gary_state: newGaryState, status: 'engaged' })
            .eq('id', wo.id)
            .eq('tenant_id', tenantId)
          await supabase.from('communications').insert({
            tenant_id:    tenantId,
            job_id:       jobId,
            work_order_id: wo.id,
            type:         'portal',
            direction:    'outbound',
            contact_type: 'trade',
            content:      'Work order issued',
          })
        })
      )
      fetchData()
    },

    // Reverts a sent work order to unsent (unlocked, unplaced, pending) so it
    // can be corrected or reallocated, and logs the cancellation.
    cancelWorkOrder: async (id, notifyTrade = false) => {
      await supabase
        .from('work_orders')
        .update({ gary_state: 'not_started', status: 'pending', sequence_order: null })
        .eq('id', id)
        .eq('tenant_id', tenantId)
      // TODO: send the actual cancellation email to the trade once the email
      // template/sender is built — for now the choice is only recorded here.
      await supabase.from('communications').insert({
        tenant_id:     tenantId,
        job_id:        jobId,
        work_order_id: id,
        type:          'portal',
        direction:     'outbound',
        contact_type:  'trade',
        content:       notifyTrade
          ? 'Work order cancelled — cancellation email requested (email sending not yet connected)'
          : 'Work order cancelled — no notification sent',
      })
      fetchData()
    },

    updateWorkOrder: async (id, updates) => {
      const wo = workOrders.find(w => w.id === id)
      if (!wo) return

      const dbUpdates: Partial<WorkOrderRow> = { ...updates }
      delete (dbUpdates as Record<string, unknown>).cushionDays
      delete (dbUpdates as Record<string, unknown>).lagDays
      delete (dbUpdates as Record<string, unknown>).lagDescription
      delete (dbUpdates as Record<string, unknown>).visits

      // Handle cushionDays → notes JSON
      if (updates.cushionDays !== undefined) {
        dbUpdates.notes = mergeCushionDays(wo.notes, updates.cushionDays)
      }

      // Optimistic update: update local state immediately
      setWorkOrders(prev =>
        prev.map(w => {
          if (w.id !== id) return w
          return { ...w, ...dbUpdates }
        })
      )

      if (Object.keys(dbUpdates).length > 0) {
        const { error } = await supabase
          .from('work_orders')
          .update(dbUpdates)
          .eq('id', id)
          .eq('tenant_id', tenantId)
        
        // If update failed, refetch to restore correct state
        if (error) {
          fetchData()
        }
      }

      // Handle visits array (for drag-and-drop placement)
      if (updates.visits && Array.isArray(updates.visits)) {
        for (const visitUpdate of updates.visits) {
          const existingVisit = wo.visits.find(v => v.visit_number === visitUpdate.visit_number)
          if (existingVisit) {
            // Update existing visit
            await supabase
              .from('work_order_visits')
              .update({
                scheduled_date: visitUpdate.scheduled_date ?? existingVisit.scheduled_date,
                estimated_hours: visitUpdate.estimated_hours ?? existingVisit.estimated_hours,
                status: visitUpdate.status ?? existingVisit.status,
              })
              .eq('id', existingVisit.id)
              .eq('tenant_id', tenantId)
          } else {
            // Create new visit
            await supabase.from('work_order_visits').insert({
              tenant_id: tenantId,
              job_id: jobId,
              work_order_id: id,
              visit_number: visitUpdate.visit_number,
              scheduled_date: visitUpdate.scheduled_date,
              estimated_hours: visitUpdate.estimated_hours,
              status: visitUpdate.status ?? 'unscheduled',
            })
          }
        }
      }

      // Handle lag → update/create first visit (legacy support)
      if (updates.lagDays !== undefined || updates.lagDescription !== undefined) {
        const firstVisit = wo.visits[0]
        if (firstVisit) {
          await supabase
            .from('work_order_visits')
            .update({
              lag_days_after:  updates.lagDays        ?? firstVisit.lag_days_after,
              lag_description: updates.lagDescription ?? firstVisit.lag_description,
            })
            .eq('id', firstVisit.id)
            .eq('tenant_id', tenantId)
        } else if (updates.lagDays !== undefined) {
          // Create first visit
          await supabase.from('work_order_visits').insert({
            tenant_id:      tenantId,
            job_id:         jobId,
            work_order_id:  id,
            visit_number:   1,
            lag_days_after: updates.lagDays,
            lag_description: updates.lagDescription ?? '',
            status:         'unscheduled',
          })
        }
      }

      fetchData()
    },

    setPredecessor: async (id: string, predecessorId: string | null) => {
      await supabase
        .from('work_orders')
        .update({ predecessor_work_order_id: predecessorId })
        .eq('id', id)
        .eq('tenant_id', tenantId)
      fetchData()
    },

    setParentWorkOrder: async (id, parentId, offsetDays) => {
      await supabase
        .from('work_orders')
        .update({ parent_work_order_id: parentId, scheduling_offset_days: offsetDays })
        .eq('id', id)
        .eq('tenant_id', tenantId)
      fetchData()
    },

    addVisit: async (workOrderId) => {
      const wo = workOrders.find(w => w.id === workOrderId)
      if (!wo) return
      const nextVisitNum = (wo.total_visits ?? 0) + 1
      await supabase.from('work_order_visits').insert({
        tenant_id:     tenantId,
        job_id:        jobId,
        work_order_id: workOrderId,
        visit_number:  nextVisitNum,
        status:        'unscheduled',
      })
      await supabase
        .from('work_orders')
        .update({ total_visits: nextVisitNum })
        .eq('id', workOrderId)
        .eq('tenant_id', tenantId)
      fetchData()
    },

    deleteVisit: async (workOrderId: string, visitId: string) => {
      const wo = workOrders.find(w => w.id === workOrderId)
      if (!wo) return

      // If this is the only visit, unplace the work order instead of deleting
      if (wo.total_visits === 1) {
        await supabase
          .from('work_orders')
          .update({ sequence_order: null })
          .eq('id', workOrderId)
          .eq('tenant_id', tenantId)
      } else {
        // Delete the visit
        await supabase
          .from('work_order_visits')
          .delete()
          .eq('id', visitId)
          .eq('tenant_id', tenantId)
        
        // Update total_visits
        const newTotalVisits = (wo.total_visits ?? 1) - 1
        await supabase
          .from('work_orders')
          .update({ total_visits: newTotalVisits })
          .eq('id', workOrderId)
          .eq('tenant_id', tenantId)
      }
      fetchData()
    },

    addWorkOrder: async (quoteId, workType) => {
      await supabase.from('work_orders').insert({
        tenant_id: tenantId,
        job_id:    jobId,
        quote_id:  quoteId,
        work_type: workType,
        status:    'pending',
        gary_state: 'not_started',
        total_visits: 1,
        current_visit: 1,
      })
      fetchData()
    },

    updateScopeItem: async (itemId, updates) => {
      // Find which work order contains this item (original scope item or WO-added item)
      const wo = workOrders.find(w =>
        w.scopeItems.some(si => si.id === itemId) ||
        w.woDisplayItems.some(di => di.id === itemId && di.isAddedInWO)
      )
      if (!wo) return

      const isAddedItem = wo.woDisplayItems.some(di => di.id === itemId && di.isAddedInWO)

      let newNotes: string
      if (isAddedItem) {
        // Update the item stored in notes.added_items
        const patch: Partial<WOAddedItem> = {}
        if ('item_description' in updates) patch.item_description = (updates.item_description ?? '') as string
        if ('room'             in updates) patch.room             = updates.room ?? null
        if (updates.qty           !== undefined) patch.qty           = updates.qty as number
        if (updates.rate_labour   !== undefined) patch.rate_labour   = updates.rate_labour as number
        if (updates.rate_materials !== undefined) patch.rate_materials = updates.rate_materials as number
        if (updates.line_total    !== undefined) patch.line_total    = updates.line_total as number
        newNotes = patchAddedItem(wo.notes, itemId, patch)
      } else {
        // Write an override for this scope item into notes — do NOT touch scope_items table
        const override: WOItemOverride = {}
        if ('item_description' in updates) override.item_description = updates.item_description ?? null
        if (updates.qty           !== undefined) override.qty           = updates.qty as number
        if (updates.rate_labour   !== undefined) override.rate_labour   = updates.rate_labour as number
        if (updates.rate_materials !== undefined) override.rate_materials = updates.rate_materials as number
        if (updates.line_total    !== undefined) override.line_total    = updates.line_total as number
        newNotes = mergeItemOverride(wo.notes, itemId, override)
      }

      // Recompute display items from the updated notes
      const { woDisplayItems, lineItemsTotal } = buildWODisplayItems(wo.scopeItems, newNotes)

      // Optimistic update
      setWorkOrders(prev => prev.map(w =>
        w.id !== wo.id ? w : { ...w, notes: newNotes, woDisplayItems, lineItemsTotal }
      ))

      const { error } = await supabase
        .from('work_orders')
        .update({ notes: newNotes })
        .eq('id', wo.id)
        .eq('tenant_id', tenantId)
      if (error) fetchData()
    },

    softDeleteScopeItem: async (workOrderId, scopeItemId) => {
      const wo = workOrders.find(w => w.id === workOrderId)
      if (!wo) return

      const addedItems  = getAddedItems(wo.notes)
      const isAddedItem = addedItems.some(ai => ai.id === scopeItemId)

      let newNotes: string
      if (isAddedItem) {
        // WO-added items are removed permanently (no undo)
        newNotes = removeAddedItem(wo.notes, scopeItemId)
      } else {
        // Original scope items are soft-deleted (toggleable)
        const current   = getDeletedScopeItemIds(wo.notes)
        const isDeleted = current.includes(scopeItemId)
        const newIds    = isDeleted
          ? current.filter(id => id !== scopeItemId)
          : [...current, scopeItemId]
        newNotes = mergeDeletedScopeItemIds(wo.notes, newIds)
      }

      const { woDisplayItems, lineItemsTotal } = buildWODisplayItems(wo.scopeItems, newNotes)

      // Optimistic update
      setWorkOrders(prev => prev.map(w =>
        w.id !== workOrderId ? w : { ...w, notes: newNotes, woDisplayItems, lineItemsTotal }
      ))

      await supabase
        .from('work_orders')
        .update({ notes: newNotes })
        .eq('id', workOrderId)
        .eq('tenant_id', tenantId)
      fetchData()
    },

    createScopeItem: async (_quoteId, tradeLabel, workOrderId, data) => {
      const wo = workOrders.find(w => w.id === workOrderId)
      if (!wo) return null

      const newId = crypto.randomUUID()
      const newItem: WOAddedItem = {
        id:               newId,
        item_description: data.item_description,
        qty:              data.qty,
        rate_labour:      data.rate_labour,
        rate_materials:   data.rate_materials,
        line_total:       data.line_total,
        room:             data.room,
        trade:            tradeLabel,
      }
      const newNotes = mergeAddedItem(wo.notes, newItem)
      const { woDisplayItems, lineItemsTotal } = buildWODisplayItems(wo.scopeItems, newNotes)

      // Optimistic update
      setWorkOrders(prev => prev.map(w =>
        w.id !== workOrderId ? w : { ...w, notes: newNotes, woDisplayItems, lineItemsTotal }
      ))

      const { error } = await supabase
        .from('work_orders')
        .update({ notes: newNotes })
        .eq('id', workOrderId)
        .eq('tenant_id', tenantId)
      if (error) fetchData()
      return newId
    },

    // Claim an unallocated scope item (originally quoted under a different
    // trade) into this work order. This never touches the item's `trade` —
    // that stays the original estimating category for margin/insurer
    // reporting — it only records which work order executes it. Affects the
    // composed fields of two work orders at once (this one gains the item;
    // whichever WO its trade would otherwise have matched loses it), so we
    // refetch rather than try to patch both optimistically.
    claimScopeItem: async (scopeItemId, workOrderId) => {
      await mutations.placeScopeItems([scopeItemId], workOrderId)
    },

    // Puts lines on a work order. Never touches the line's `trade` — that
    // stays the original estimating category for margin/insurer reporting —
    // it only records which work order does it. A sent work order is locked
    // (the database refuses it too).
    placeScopeItems: async (scopeItemIds, workOrderId) => {
      const wo = workOrders.find(w => w.id === workOrderId)
      if (!wo || woIsSent(wo) || scopeItemIds.length === 0) return
      const { error } = await supabase
        .from('scope_items')
        .update({ assigned_work_order_id: workOrderId })
        .in('id', scopeItemIds)
        .eq('tenant_id', tenantId)
      if (error) { console.error('Failed to place scope items:', error); alert(error.message) }
      fetchData()
    },

    deleteWorkOrder: async (id) => {
      // Clear predecessor/parent references from other work orders
      await supabase
        .from('work_orders')
        .update({ predecessor_work_order_id: null })
        .eq('predecessor_work_order_id', id)
        .eq('tenant_id', tenantId)
      await supabase
        .from('work_orders')
        .update({ parent_work_order_id: null, scheduling_offset_days: null })
        .eq('parent_work_order_id', id)
        .eq('tenant_id', tenantId)
      // Delete visits
      await supabase
        .from('work_order_visits')
        .delete()
        .eq('work_order_id', id)
        .eq('tenant_id', tenantId)
      // Delete the work order
      await supabase
        .from('work_orders')
        .delete()
        .eq('id', id)
        .eq('tenant_id', tenantId)
      fetchData()
    },

    addWorkOrderForTrade: async (tradeName, itemIds) => {
      const items = scopeItems.filter(si => itemIds.includes(si.id))
      const key = tradeName.trim().toLowerCase()
      const lastSent = workOrders
        .filter(w => woIsSent(w) && w.work_type !== 'make_safe' && w.tradeTypeLabel.trim().toLowerCase() === key)
        .sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
        .at(-1)
      const hours = items.reduce((s, si) => s + (si.estimated_hours ?? 0), 0)
      const { data: created, error } = await supabase.from('work_orders').insert({
        tenant_id:    tenantId,
        job_id:       jobId,
        quote_id:     items[0]?.quote_id ?? quotes.at(-1)?.id ?? null,
        trade_name:   tradeName,
        trade_id:     lastSent?.trade_id ?? null,
        work_type:    'repair',
        status:       'pending',
        gary_state:   'not_started',
        estimated_hours: hours,
        total_visits: 1,
        current_visit: 1,
        notes:        lastSent ? mergeFollowsWorkOrderId(null, lastSent.id) : null,
      }).select('id').single()
      if (error || !created) { console.error('Failed to create work order:', error); fetchData(); return }
      await supabase.from('work_order_visits').insert({
        tenant_id: tenantId, job_id: jobId, work_order_id: created.id, visit_number: 1, estimated_hours: hours, status: 'unscheduled',
      })
      if (itemIds.length > 0) {
        await supabase.from('scope_items').update({ assigned_work_order_id: created.id }).in('id', itemIds).eq('tenant_id', tenantId)
      }
      fetchData()
    },

    lockWorkOrder: async (id) => {
      const wo = workOrders.find(w => w.id === id)
      if (!wo) return
      const newGaryState = wo.predecessor_work_order_id ? 'waiting_on_dependent' : 'waiting_reply'
      await supabase
        .from('work_orders')
        .update({ gary_state: newGaryState, status: 'engaged' })
        .eq('id', id)
        .eq('tenant_id', tenantId)
      await supabase.from('communications').insert({
        tenant_id:     tenantId,
        job_id:        jobId,
        work_order_id: id,
        type:          'portal',
        direction:     'outbound',
        contact_type:  'trade',
        content:       'Work order sent and locked',
      })
      fetchData()
    },
  }

  return { workOrders, scopeItems, quotes, trades, invoices, isLoading, error, refetch: fetchData, mutations }
}

// ── Helpers used by mutations (exported for components that need them) ─────────
function woIsPlaced(wo: WorkOrderWithDetails): boolean {
  return wo.sequence_order !== null && wo.sequence_order !== undefined
}
