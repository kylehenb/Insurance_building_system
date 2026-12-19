import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { workOrderAmountFor } from '@/lib/work-orders/work-order-pdf'
import { exGstOf } from './checks'
import { addDays, perthDay } from './dates'
import { bankForBsb, formatBsb, maskAccount } from './bank'
import { payableAmount, type Bill, type BillStatus } from './types'

// What the Bills to pay screen shows (tech spec §28.6): the bills by tab,
// each with its trade, job and work order and where it stands against the
// allocation; the totals at the top; and one bill in full for the approval
// panel.

type WorkOrderRow = Database['public']['Tables']['work_orders']['Row']
type ScopeItemRow = Database['public']['Tables']['scope_items']['Row']

export const BILL_TABS = ['needs_matching', 'received', 'approved', 'rejected', 'paid', 'all'] as const
export type BillTab = typeof BILL_TABS[number]

export interface AllocationSummary {
  allocation: number | null
  /** Ex GST, every bill on the work order not declined (this one included) */
  invoiced: number
  approved: number
  paid: number
  /** allocation − invoiced (negative: over) */
  remaining: number | null
}

export interface BillRow extends Bill {
  trade_name: string | null
  job_number: string | null
  address: string | null
  work_order_ref: string | null
  work_order_trade: string | null
  allocation: AllocationSummary | null
  /** Days until pay-by (negative: past it) */
  days_left: number | null
}

export interface BillTotals {
  needsMatching: number
  needsApproval: number
  approvedCount: number
  /** Inc GST, approved and not paid */
  approvedToPay: number
  /** Inc GST, not declined or paid, pay-by within 7 days */
  dueThisWeek: number
  /** Inc GST, not declined or paid, pay-by passed */
  overdue: number
}

async function allocations(db: SupabaseClient, tenantId: string, workOrderIds: string[]): Promise<Map<string, AllocationSummary>> {
  const out = new Map<string, AllocationSummary>()
  if (!workOrderIds.length) return out
  const [{ data: wos }, { data: items }, { data: bills }] = await Promise.all([
    db.from('work_orders').select('*').eq('tenant_id', tenantId).in('id', workOrderIds),
    db.from('scope_items').select('*').eq('tenant_id', tenantId).in('assigned_work_order_id', workOrderIds),
    db.from('bills').select('work_order_id, status, amount_ex_gst, gst, amount_inc_gst, amount_to_pay').eq('tenant_id', tenantId).in('work_order_id', workOrderIds).neq('status', 'rejected'),
  ])
  for (const wo of (wos ?? []) as WorkOrderRow[]) {
    const allocation = workOrderAmountFor(wo, (items ?? []) as ScopeItemRow[])
    const mine = ((bills ?? []) as (Pick<Bill, 'work_order_id' | 'status' | 'amount_ex_gst' | 'gst' | 'amount_inc_gst' | 'amount_to_pay'>)[]).filter(b => b.work_order_id === wo.id)
    const sum = (rows: typeof mine) => Math.round(rows.reduce((s, b) => s + exGstOf(b), 0) * 100) / 100
    const invoiced = sum(mine)
    out.set(wo.id, {
      allocation,
      invoiced,
      approved: sum(mine.filter(b => b.status === 'approved' || b.status === 'paid')),
      paid: sum(mine.filter(b => b.status === 'paid')),
      remaining: allocation != null ? Math.round((allocation - invoiced) * 100) / 100 : null,
    })
  }
  return out
}

/** Bills with their trade, job, work order and allocation */
export async function decorate(db: SupabaseClient, tenantId: string, bills: Bill[]): Promise<BillRow[]> {
  const ids = (key: 'trade_id' | 'job_id' | 'work_order_id') => [...new Set(bills.map(b => b[key]).filter((v): v is string => !!v))]
  const [tradeIds, jobIds, woIds] = [ids('trade_id'), ids('job_id'), ids('work_order_id')]
  const [{ data: trades }, { data: jobs }, { data: wos }, allocs] = await Promise.all([
    tradeIds.length ? db.from('trades').select('id, business_name').eq('tenant_id', tenantId).in('id', tradeIds) : Promise.resolve({ data: [] }),
    jobIds.length ? db.from('jobs').select('id, job_number, property_address').eq('tenant_id', tenantId).in('id', jobIds) : Promise.resolve({ data: [] }),
    woIds.length ? db.from('work_orders').select('id, work_order_ref, trade_name').eq('tenant_id', tenantId).in('id', woIds) : Promise.resolve({ data: [] }),
    allocations(db, tenantId, woIds),
  ])
  const tradeById = new Map((trades ?? []).map(t => [t.id as string, t.business_name as string | null]))
  const jobById = new Map((jobs ?? []).map(j => [j.id as string, j as { job_number: string | null; property_address: string | null }]))
  const woById = new Map((wos ?? []).map(w => [w.id as string, w as { work_order_ref: string | null; trade_name: string | null }]))
  const today = perthDay(new Date())
  return bills.map(b => ({
    ...b,
    trade_name: b.trade_id ? tradeById.get(b.trade_id) ?? null : null,
    job_number: b.job_id ? jobById.get(b.job_id)?.job_number ?? null : null,
    address: b.job_id ? jobById.get(b.job_id)?.property_address ?? null : null,
    work_order_ref: b.work_order_id ? woById.get(b.work_order_id)?.work_order_ref ?? null : null,
    work_order_trade: b.work_order_id ? woById.get(b.work_order_id)?.trade_name ?? null : null,
    allocation: b.work_order_id ? allocs.get(b.work_order_id) ?? null : null,
    days_left: b.pay_by ? Math.round((Date.parse(`${b.pay_by}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000) : null,
  }))
}

export async function listBills(db: SupabaseClient, tenantId: string, tab: BillTab, opts: { jobId?: string | null } = {}): Promise<BillRow[]> {
  let q = db.from('bills').select('*').eq('tenant_id', tenantId)
  if (tab !== 'all') q = q.eq('status', tab as BillStatus)
  if (opts.jobId) q = q.eq('job_id', opts.jobId)
  q = tab === 'paid' || tab === 'rejected' || tab === 'all'
    ? q.order('received_at', { ascending: false }).limit(300)
    : q.order('pay_by', { ascending: true, nullsFirst: false }).order('received_at', { ascending: true }).limit(500)
  const { data } = await q
  return decorate(db, tenantId, (data ?? []) as Bill[])
}

/** Pure: the totals at the top, from bills that aren't declined or paid. Exported for tests. */
export function totalsOf(bills: Pick<Bill, 'status' | 'pay_by' | 'amount_to_pay' | 'amount_inc_gst'>[], today: string): BillTotals {
  const open = bills.filter(b => b.status !== 'rejected' && b.status !== 'paid')
  const weekEnd = addDays(today, 7)
  const sum = (rows: typeof open) => Math.round(rows.reduce((s, b) => s + payableAmount(b), 0) * 100) / 100
  return {
    needsMatching: open.filter(b => b.status === 'needs_matching').length,
    needsApproval: open.filter(b => b.status === 'received').length,
    approvedCount: open.filter(b => b.status === 'approved').length,
    approvedToPay: sum(open.filter(b => b.status === 'approved')),
    dueThisWeek: sum(open.filter(b => b.pay_by && b.pay_by <= weekEnd && b.pay_by >= today)),
    overdue: sum(open.filter(b => b.pay_by && b.pay_by < today)),
  }
}

export async function billTotals(db: SupabaseClient, tenantId: string): Promise<BillTotals> {
  const { data } = await db.from('bills').select('status, pay_by, amount_to_pay, amount_inc_gst').eq('tenant_id', tenantId).in('status', ['needs_matching', 'received', 'approved']).limit(2000)
  return totalsOf((data ?? []) as Pick<Bill, 'status' | 'pay_by' | 'amount_to_pay' | 'amount_inc_gst'>[], perthDay(new Date()))
}

export interface BillDetail {
  bill: BillRow
  /** The other bills on the same work order */
  siblings: BillRow[]
  pdfUrl: string | null
  trade: { id: string; business_name: string | null; contact_email: string | null; phone: string | null; abn: string | null } | null
  /** The trade's verified account; masked unless the viewer may see bank details */
  verifiedAccount: { bsb: string; account: string; account_name: string | null; bank: string | null; verified_at: string } | null
  /** A proposed account for the trade, waiting for approval */
  pendingBankChange: { id: string; bsb: string; account: string; bank: string | null; is_change: boolean; source_note: string | null } | null
  /** The trade's work orders on the bill's job (or all open ones) to pick from */
  workOrderChoices: { id: string; job_id: string; job_number: string | null; address: string | null; work_order_ref: string | null; trade_name: string | null; status: string | null }[]
}

export async function getBillDetail(db: SupabaseClient, tenantId: string, billId: string, opts: { showBank: boolean }): Promise<BillDetail | null> {
  const { data } = await db.from('bills').select('*').eq('tenant_id', tenantId).eq('id', billId).maybeSingle()
  if (!data) return null
  const bill = data as Bill
  const [row] = await decorate(db, tenantId, [bill])
  const { data: sibs } = bill.work_order_id
    ? await db.from('bills').select('*').eq('tenant_id', tenantId).eq('work_order_id', bill.work_order_id).neq('id', bill.id).order('received_at')
    : { data: [] }
  const siblings = await decorate(db, tenantId, (sibs ?? []) as Bill[])
  const { data: signed } = bill.pdf_storage_path ? await db.storage.from('job-files').createSignedUrl(bill.pdf_storage_path, 60 * 30) : { data: null }

  const { data: tradeRow } = bill.trade_id ? await db.from('trades').select('id, business_name, contact_email, contact_mobile, contact_office, abn').eq('tenant_id', tenantId).eq('id', bill.trade_id).maybeSingle() : { data: null }
  const t = tradeRow as { id: string; business_name: string | null; contact_email: string | null; contact_mobile: string | null; contact_office: string | null; abn: string | null } | null
  const show = (acc: string) => (opts.showBank ? acc : maskAccount(acc))
  const { data: acc } = bill.trade_id ? await db.from('trade_bank_accounts').select('bsb, account_number, account_name, verified_at').eq('tenant_id', tenantId).eq('trade_id', bill.trade_id).maybeSingle() : { data: null }
  const { data: pending } = bill.trade_id ? await db.from('trade_bank_changes').select('id, bsb, account_number, old_account_number, source_note').eq('tenant_id', tenantId).eq('trade_id', bill.trade_id).eq('status', 'pending').order('created_at', { ascending: false }).limit(1) : { data: [] }
  const p = (pending ?? [])[0] as { id: string; bsb: string; account_number: string; old_account_number: string | null; source_note: string | null } | undefined

  // Work orders to pick from: the trade's (on any of IRC's jobs), or the job's
  let woQ = db.from('work_orders').select('id, job_id, work_order_ref, trade_name, status, trade_id').eq('tenant_id', tenantId).neq('status', 'cancelled').limit(60)
  woQ = bill.trade_id ? woQ.eq('trade_id', bill.trade_id) : bill.job_id ? woQ.eq('job_id', bill.job_id) : woQ.eq('id', '00000000-0000-0000-0000-000000000000')
  const { data: woRows } = await woQ
  const woJobIds = [...new Set((woRows ?? []).map(w => w.job_id as string))]
  const { data: woJobs } = woJobIds.length ? await db.from('jobs').select('id, job_number, property_address, insurer').eq('tenant_id', tenantId).in('id', woJobIds) : { data: [] }
  const jobInfo = new Map((woJobs ?? []).map(j => [j.id as string, j as { job_number: string | null; property_address: string | null; insurer: string | null }]))
  const workOrderChoices = (woRows ?? [])
    .filter(w => jobInfo.get(w.job_id as string)?.insurer !== 'Midcity')
    .map(w => ({ id: w.id as string, job_id: w.job_id as string, job_number: jobInfo.get(w.job_id as string)?.job_number ?? null, address: jobInfo.get(w.job_id as string)?.property_address ?? null, work_order_ref: w.work_order_ref as string | null, trade_name: w.trade_name as string | null, status: w.status as string | null }))

  return {
    bill: row,
    siblings,
    pdfUrl: signed?.signedUrl ?? null,
    trade: t ? { id: t.id, business_name: t.business_name, contact_email: t.contact_email, phone: t.contact_mobile || t.contact_office, abn: t.abn } : null,
    verifiedAccount: acc ? { bsb: formatBsb(acc.bsb as string), account: show(acc.account_number as string), account_name: acc.account_name as string | null, bank: bankForBsb(acc.bsb as string), verified_at: acc.verified_at as string } : null,
    pendingBankChange: p ? { id: p.id, bsb: formatBsb(p.bsb), account: show(p.account_number), bank: bankForBsb(p.bsb), is_change: !!p.old_account_number, source_note: p.source_note } : null,
    workOrderChoices,
  }
}
