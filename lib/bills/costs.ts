import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { workOrderAmountFor } from '@/lib/work-orders/work-order-pdf'
import { isFieldAppJob } from '@/lib/jobs/field-app'
import { exGstOf } from './checks'
import type { Bill } from './types'

// Job costs and margin (tech spec §28.7): what the job brings in (the
// approved insurer quote, what's been invoiced, what's been paid) against
// what it costs (each work order's allocation and the trade and supplier
// bills on it). Everything is before GST. `jobCostsFrom` is the rule on rows
// already loaded (pure, tested); `jobCosts` loads them.

type WorkOrderRow = Database['public']['Tables']['work_orders']['Row']
type ScopeItemRow = Database['public']['Tables']['scope_items']['Row']

const round2 = (n: number) => Math.round(n * 100) / 100
const APPROVED_QUOTES = ['approved', 'partially_approved']
const DEFAULT_GST = 0.1

export interface WorkOrderCost {
  work_order_id: string
  work_order_ref: string | null
  trade_name: string | null
  status: string | null
  allocation: number | null
  /** Bills not declined */
  invoiced: number
  approved: number
  paid: number
  /** allocation − invoiced (negative: over) */
  difference: number | null
  /** A final invoice has come in */
  final_in: boolean
  bill_count: number
}

export interface JobCosts {
  job_id: string
  money_in: {
    /** Approved insurer quotes, before GST */
    quoted: number
    /** Invoices sent (not drafts or voided), before GST */
    invoiced: number
    paid: number
    /** Draft invoices not sent yet */
    draft: number
  }
  work_orders: WorkOrderCost[]
  /** Bills on the job with no work order (suppliers) */
  other_bills: { count: number; invoiced: number; approved: number; paid: number }
  money_out: {
    allocated: number
    invoiced: number
    approved: number
    paid: number
    /** What the job is expected to cost: per work order the larger of allocation and invoiced, plus other bills */
    expected: number
  }
  margin: {
    /** Quoted − expected cost */
    expected: number | null
    expected_pct: number | null
    /** Invoiced to the insurer − costs invoiced so far (null until something's invoiced to the insurer) */
    actual: number | null
    actual_pct: number | null
  }
  /** Work orders over their allocation */
  over: { work_order_ref: string | null; trade_name: string | null; by: number }[]
  /** Bills waiting for approval on the job */
  waiting_approval: number
}

export interface CostRows {
  jobId: string
  quotes: { status: string | null; approved_amount: number | null; total_amount: number | null; gst_pct: number | null; is_active_version: boolean | null }[]
  invoices: { status: string | null; direction: string | null; amount_ex_gst: number | null; amount_inc_gst: number | null; gst: number | null; paid_date: string | null }[]
  workOrders: WorkOrderRow[]
  scopeItems: ScopeItemRow[]
  bills: Pick<Bill, 'work_order_id' | 'status' | 'kind' | 'amount_ex_gst' | 'gst' | 'amount_inc_gst' | 'amount_to_pay'>[]
}

const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 1000) / 10 : null)

/** Pure: the job's costs and margin from its rows. Exported for tests. */
export function jobCostsFrom(rows: CostRows): JobCosts {
  const quoted = round2(rows.quotes
    .filter(q => APPROVED_QUOTES.includes(q.status ?? '') && q.is_active_version !== false)
    .reduce((s, q) => {
      const inc = Number(q.approved_amount ?? q.total_amount ?? 0)
      return s + inc / (1 + (q.gst_pct ?? DEFAULT_GST))
    }, 0))

  const out = rows.invoices.filter(i => i.direction !== 'inbound' && i.status !== 'voided')
  const exOf = (i: CostRows['invoices'][number]) => Number(i.amount_ex_gst ?? (i.amount_inc_gst != null ? Number(i.amount_inc_gst) - Number(i.gst ?? Number(i.amount_inc_gst) / 11) : 0))
  const sent = out.filter(i => i.status !== 'draft')
  const moneyIn = {
    quoted,
    invoiced: round2(sent.reduce((s, i) => s + exOf(i), 0)),
    paid: round2(sent.filter(i => i.status === 'paid' || i.paid_date).reduce((s, i) => s + exOf(i), 0)),
    draft: round2(out.filter(i => i.status === 'draft').reduce((s, i) => s + exOf(i), 0)),
  }

  const live = rows.bills.filter(b => b.status !== 'rejected')
  const sum = (bs: typeof live) => round2(bs.reduce((s, b) => s + exGstOf(b), 0))
  const approvedOf = (bs: typeof live) => bs.filter(b => b.status === 'approved' || b.status === 'paid')

  const workOrders: WorkOrderCost[] = rows.workOrders
    .filter(w => w.status !== 'cancelled')
    .map(w => {
      const mine = live.filter(b => b.work_order_id === w.id)
      const allocation = workOrderAmountFor(w, rows.scopeItems)
      const invoiced = sum(mine)
      return {
        work_order_id: w.id,
        work_order_ref: w.work_order_ref,
        trade_name: w.trade_name,
        status: w.status,
        allocation,
        invoiced,
        approved: sum(approvedOf(mine)),
        paid: sum(mine.filter(b => b.status === 'paid')),
        difference: allocation != null ? round2(allocation - invoiced) : null,
        final_in: mine.some(b => b.kind === 'final'),
        bill_count: mine.length,
      }
    })
  const woIds = new Set(workOrders.map(w => w.work_order_id))
  const loose = live.filter(b => !b.work_order_id || !woIds.has(b.work_order_id))
  const otherBills = { count: loose.length, invoiced: sum(loose), approved: sum(approvedOf(loose)), paid: sum(loose.filter(b => b.status === 'paid')) }

  const allocated = round2(workOrders.reduce((s, w) => s + (w.allocation ?? 0), 0))
  const expected = round2(workOrders.reduce((s, w) => s + Math.max(w.allocation ?? 0, w.invoiced), 0) + otherBills.invoiced)
  const costsInvoiced = round2(workOrders.reduce((s, w) => s + w.invoiced, 0) + otherBills.invoiced)
  const moneyOut = {
    allocated,
    invoiced: costsInvoiced,
    approved: round2(workOrders.reduce((s, w) => s + w.approved, 0) + otherBills.approved),
    paid: round2(workOrders.reduce((s, w) => s + w.paid, 0) + otherBills.paid),
    expected,
  }

  const expectedMargin = quoted > 0 ? round2(quoted - expected) : null
  const actualMargin = moneyIn.invoiced > 0 ? round2(moneyIn.invoiced - costsInvoiced) : null
  return {
    job_id: rows.jobId,
    money_in: moneyIn,
    work_orders: workOrders,
    other_bills: otherBills,
    money_out: moneyOut,
    margin: {
      expected: expectedMargin,
      expected_pct: expectedMargin != null ? pct(expectedMargin, quoted) : null,
      actual: actualMargin,
      actual_pct: actualMargin != null ? pct(actualMargin, moneyIn.invoiced) : null,
    },
    over: workOrders.filter(w => w.difference != null && w.difference < 0).map(w => ({ work_order_ref: w.work_order_ref, trade_name: w.trade_name, by: round2(-w.difference!) })),
    waiting_approval: rows.bills.filter(b => b.status === 'received' || b.status === 'needs_matching').length,
  }
}

export class JobCostsError extends Error {}

/** The job's costs and margin. Midcity's jobs aren't IRC's: refused. */
export async function jobCosts(db: SupabaseClient, tenantId: string, jobId: string): Promise<JobCosts> {
  const { data: job } = await db.from('jobs').select('id, insurer').eq('tenant_id', tenantId).eq('id', jobId).maybeSingle()
  if (!job) throw new JobCostsError('Job not found.')
  if (isFieldAppJob(job as { insurer: string | null })) throw new JobCostsError('That\'s a Midcity job — its costs aren\'t IRC\'s.')
  const [quotes, invoices, wos, bills] = await Promise.all([
    db.from('quotes').select('status, approved_amount, total_amount, gst_pct, is_active_version').eq('tenant_id', tenantId).eq('job_id', jobId),
    db.from('invoices').select('status, direction, amount_ex_gst, amount_inc_gst, gst, paid_date').eq('tenant_id', tenantId).eq('job_id', jobId),
    db.from('work_orders').select('*').eq('tenant_id', tenantId).eq('job_id', jobId),
    db.from('bills').select('work_order_id, status, kind, amount_ex_gst, gst, amount_inc_gst, amount_to_pay').eq('tenant_id', tenantId).eq('job_id', jobId),
  ])
  const workOrders = (wos.data ?? []) as WorkOrderRow[]
  const ids = workOrders.map(w => w.id)
  const { data: items } = ids.length
    ? await db.from('scope_items').select('*').eq('tenant_id', tenantId).in('assigned_work_order_id', ids)
    : { data: [] }
  return jobCostsFrom({
    jobId,
    quotes: (quotes.data ?? []) as CostRows['quotes'],
    invoices: (invoices.data ?? []) as CostRows['invoices'],
    workOrders,
    scopeItems: (items ?? []) as ScopeItemRow[],
    bills: (bills.data ?? []) as CostRows['bills'],
  })
}
