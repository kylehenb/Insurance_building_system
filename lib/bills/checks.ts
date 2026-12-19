import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { workOrderAmountFor } from '@/lib/work-orders/work-order-pdf'
import { formatBsb, maskAccount, sameAccount, type BankAccount } from './bank'
import { daysBetween, perthDay } from './dates'
import type { Bill, BillFlag } from './types'

// The checks run on every bill (tech spec §28): over allocation, duplicates,
// a deposit not taken off, ABN, GST, bank details, works not complete,
// arithmetic. `computeFlags` is the rule on facts already loaded (pure,
// tested); `refreshFlags` loads them and saves the result on the bill.
//
// Severity: 'block' — can't go through without the owner looking at it and
// saying why (or, for bank details, can't be paid until the account is
// approved); 'warn' — worth a look; 'info' — for knowing.

type WorkOrderRow = Database['public']['Tables']['work_orders']['Row']
type ScopeItemRow = Database['public']['Tables']['scope_items']['Row']

const money = (n: number) => `$${n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const round2 = (n: number) => Math.round(n * 100) / 100

/** The bill's amount before GST, as it will be paid (an edited amount to pay counts) */
export function exGstOf(b: Pick<Bill, 'amount_ex_gst' | 'gst' | 'amount_inc_gst' | 'amount_to_pay'>): number {
  const inc = b.amount_inc_gst != null ? Number(b.amount_inc_gst) : null
  let ex = b.amount_ex_gst != null ? Number(b.amount_ex_gst)
    : inc != null && b.gst != null ? inc - Number(b.gst)
      : inc != null ? inc / 1.1 : 0
  if (b.amount_to_pay != null && inc) ex = Number(b.amount_to_pay) * (ex / inc)
  return round2(ex)
}

export type CheckBill = Pick<Bill,
  'id' | 'kind' | 'trade_id' | 'job_id' | 'work_order_id' | 'invoice_number' | 'invoice_date' | 'received_at' | 'abn' |
  'amount_ex_gst' | 'gst' | 'amount_inc_gst' | 'amount_to_pay' | 'bank_bsb' | 'bank_account_number' | 'lines' |
  'pdf_hash' | 'read_status' | 'status'> & { less_paid?: number | null }

export type OtherBill = Pick<Bill,
  'id' | 'kind' | 'trade_id' | 'job_id' | 'work_order_id' | 'invoice_number' | 'received_at' | 'amount_ex_gst' | 'gst' |
  'amount_inc_gst' | 'amount_to_pay' | 'pdf_hash' | 'status'>

export interface CheckContext {
  bill: CheckBill
  /** Allocated amount (ex GST) of the bill's work order; null when it has none or no work order */
  allocation: number | null
  /** Other bills that could matter: same work order, same trade, same file */
  others: OtherBill[]
  trade: { abn: string | null; business_name: string | null } | null
  verifiedAccount: Pick<BankAccount, 'bsb' | 'account_number'> | null
  /** The work order's works are complete (status or every visit) */
  worksComplete: boolean | null
}

export function computeFlags(ctx: CheckContext): BillFlag[] {
  const { bill } = ctx
  const flags: BillFlag[] = []
  const live = ctx.others.filter(o => o.id !== bill.id && o.status !== 'rejected')

  if (bill.read_status === 'failed') {
    flags.push({ code: 'unreadable', severity: 'block', message: 'The invoice couldn\'t be read — check the amounts and details against the PDF and fill them in.' })
  }

  // Duplicates
  const sameNumber = bill.invoice_number && bill.trade_id
    ? live.filter(o => o.trade_id === bill.trade_id && o.invoice_number && o.invoice_number.trim().toLowerCase() === bill.invoice_number!.trim().toLowerCase())
    : []
  const sameFile = bill.pdf_hash ? live.filter(o => o.pdf_hash === bill.pdf_hash) : []
  const billInc = bill.amount_to_pay ?? bill.amount_inc_gst
  const sameAmount = bill.trade_id && bill.job_id && billInc != null
    ? live.filter(o => o.trade_id === bill.trade_id && o.job_id === bill.job_id && Number(o.amount_to_pay ?? o.amount_inc_gst) === Number(billInc)
      && Math.abs(daysBetween(perthDay(o.received_at), perthDay(bill.received_at))) <= 30)
    : []
  const dup = sameNumber[0] ?? sameFile[0] ?? sameAmount[0]
  if (dup) {
    const why = sameNumber.length ? `the same invoice number (${bill.invoice_number})` : sameFile.length ? 'the same PDF' : `the same amount (${money(Number(billInc))}) on the same job within 30 days`
    flags.push({ code: 'duplicate', severity: 'block', message: `Possible duplicate: another invoice from this trade has ${why}. It won't be paid twice — decline one.`, detail: { other_bill_id: dup.id, other_status: dup.status } })
  }

  // Against the allocation
  const onWo = bill.work_order_id ? live.filter(o => o.work_order_id === bill.work_order_id && o.id !== dup?.id) : []
  const earlier = round2(onWo.reduce((sum, o) => sum + exGstOf(o), 0))
  const thisEx = exGstOf(bill)
  if (bill.work_order_id) {
    if (ctx.allocation == null || ctx.allocation <= 0) {
      flags.push({ code: 'no_allocation', severity: 'warn', message: 'This work order has no allocated amount, so the invoice can\'t be checked against one.' })
    } else {
      const total = round2(earlier + thisEx)
      const over = round2(total - ctx.allocation)
      if (over > 0.009) {
        const pct = Math.round((over / ctx.allocation) * 1000) / 10
        flags.push({
          code: 'over_allocation', severity: 'block',
          message: `${money(over)} (${pct}%) over the allocated ${money(ctx.allocation)} ex GST${earlier > 0 ? ` — ${money(earlier)} already invoiced on this work order, plus ${money(thisEx)} on this one` : ''}.`,
          detail: { allocation: ctx.allocation, earlier, this_ex_gst: thisEx, total, over, pct },
        })
      }
    }
  } else if (bill.trade_id && bill.job_id && bill.kind !== 'supplier') {
    flags.push({ code: 'no_work_order', severity: 'warn', message: 'This trade has no work order on this job — check it\'s our work, or pick the work order.' })
  }

  // A final invoice after a deposit, for the full amount
  const priorDeposits = onWo.filter(o => o.kind === 'deposit' || o.kind === 'progress')
  if (bill.kind === 'final' && priorDeposits.length && !(bill.less_paid && bill.less_paid > 0)) {
    const deposits = round2(priorDeposits.reduce((sum, o) => sum + exGstOf(o), 0))
    const looksFull = ctx.allocation != null ? thisEx >= ctx.allocation * 0.95 : true
    if (looksFull) {
      flags.push({ code: 'deposit_not_deducted', severity: 'block', message: `${money(deposits)} ex GST in deposits or progress claims was already invoiced on this work order, and this final invoice doesn't seem to take it off.`, detail: { deposits } })
    }
  }

  // ABN
  const tradeAbn = (ctx.trade?.abn ?? '').replace(/\D/g, '')
  const billAbn = (bill.abn ?? '').replace(/\D/g, '')
  if (tradeAbn.length === 11 && billAbn.length === 11 && tradeAbn !== billAbn) {
    flags.push({ code: 'abn_mismatch', severity: 'warn', message: `The ABN on the invoice (${billAbn}) isn't the one on file for ${ctx.trade?.business_name ?? 'this trade'} (${tradeAbn}).` })
  }

  // GST is 10% or nothing
  if (bill.amount_ex_gst != null && bill.gst != null && Number(bill.gst) !== 0) {
    const expected = round2(Number(bill.amount_ex_gst) * 0.1)
    if (Math.abs(expected - Number(bill.gst)) > 0.05) {
      flags.push({ code: 'gst_unexpected', severity: 'warn', message: `GST of ${money(Number(bill.gst))} isn't 10% of ${money(Number(bill.amount_ex_gst))} (that would be ${money(expected)}).` })
    }
  }

  // Bank details
  const printed = bill.bank_bsb && bill.bank_account_number ? { bsb: bill.bank_bsb, account_number: bill.bank_account_number } : null
  if (ctx.verifiedAccount && printed && !sameAccount(ctx.verifiedAccount, printed)) {
    flags.push({
      code: 'bank_changed', severity: 'block',
      message: `The bank account on this invoice (${formatBsb(printed.bsb)} ${maskAccount(printed.account_number)}) is NOT the verified one (${formatBsb(ctx.verifiedAccount.bsb)} ${maskAccount(ctx.verifiedAccount.account_number)}). Don't pay it until you've called the trade on the number on file — not one on the invoice or email — and approved the change.`,
    })
  } else if (bill.trade_id && !ctx.verifiedAccount) {
    flags.push({ code: 'bank_unverified', severity: 'info', message: printed ? 'This trade has no verified bank account yet — the details on this invoice are waiting for your approval in Bank details.' : 'This trade has no verified bank account yet, and none is printed on this invoice.' })
  }

  // Final invoice before the works are done
  if (bill.kind === 'final' && bill.work_order_id && ctx.worksComplete === false) {
    flags.push({ code: 'works_incomplete', severity: 'warn', message: 'The work order\'s works aren\'t marked complete yet.' })
  }

  // Arithmetic
  const inc = bill.amount_inc_gst != null ? Number(bill.amount_inc_gst) : null
  if (bill.amount_ex_gst != null && bill.gst != null && inc != null && Math.abs(Number(bill.amount_ex_gst) + Number(bill.gst) - inc) > 0.05) {
    flags.push({ code: 'arithmetic', severity: 'warn', message: `${money(Number(bill.amount_ex_gst))} + GST ${money(Number(bill.gst))} doesn't make the total of ${money(inc)}.` })
  } else {
    const lineAmounts = (bill.lines ?? []).map(l => l.amount).filter((a): a is number => typeof a === 'number')
    if (lineAmounts.length >= 2) {
      const sum = round2(lineAmounts.reduce((s, a) => s + a, 0))
      const targets = [bill.amount_ex_gst, bill.amount_inc_gst].filter((t): t is number => t != null).map(Number)
      const lessPaid = bill.less_paid ?? 0
      if (targets.length && !targets.some(t => Math.abs(t - sum) <= 1 || Math.abs(t - (sum - lessPaid)) <= 1)) {
        flags.push({ code: 'arithmetic', severity: 'warn', message: `The lines add up to ${money(sum)}, which isn't the invoice's total.` })
      }
    }
  }

  return flags
}

/** The allocated amount (ex GST) of a work order: the same figure as its PDF */
export async function workOrderAllocation(db: SupabaseClient, tenantId: string, workOrderId: string): Promise<{ allocation: number | null; workOrder: WorkOrderRow | null }> {
  const { data: wo } = await db.from('work_orders').select('*').eq('tenant_id', tenantId).eq('id', workOrderId).maybeSingle()
  if (!wo) return { allocation: null, workOrder: null }
  const { data: items } = await db.from('scope_items').select('*').eq('tenant_id', tenantId).eq('assigned_work_order_id', workOrderId)
  return { allocation: workOrderAmountFor(wo as WorkOrderRow, (items ?? []) as ScopeItemRow[]), workOrder: wo as WorkOrderRow }
}

const OTHER_COLUMNS = 'id, kind, trade_id, job_id, work_order_id, invoice_number, received_at, amount_ex_gst, gst, amount_inc_gst, amount_to_pay, pdf_hash, status'

/** Loads what the checks need for a bill */
export async function loadCheckContext(db: SupabaseClient, bill: Bill): Promise<CheckContext> {
  const t = bill.tenant_id
  const ors: string[] = []
  if (bill.work_order_id) ors.push(`work_order_id.eq.${bill.work_order_id}`)
  if (bill.trade_id) ors.push(`trade_id.eq.${bill.trade_id}`)
  if (bill.pdf_hash) ors.push(`pdf_hash.eq.${bill.pdf_hash}`)
  const [{ data: others }, alloc, { data: trade }, { data: account }, { data: visits }] = await Promise.all([
    ors.length ? db.from('bills').select(OTHER_COLUMNS).eq('tenant_id', t).neq('id', bill.id).or(ors.join(',')).limit(500) : Promise.resolve({ data: [] }),
    bill.work_order_id ? workOrderAllocation(db, t, bill.work_order_id) : Promise.resolve({ allocation: null, workOrder: null }),
    bill.trade_id ? db.from('trades').select('abn, business_name').eq('tenant_id', t).eq('id', bill.trade_id).maybeSingle() : Promise.resolve({ data: null }),
    bill.trade_id ? db.from('trade_bank_accounts').select('bsb, account_number').eq('tenant_id', t).eq('trade_id', bill.trade_id).maybeSingle() : Promise.resolve({ data: null }),
    bill.work_order_id ? db.from('work_order_visits').select('status').eq('tenant_id', t).eq('work_order_id', bill.work_order_id) : Promise.resolve({ data: [] }),
  ])
  let worksComplete: boolean | null = null
  if (alloc.workOrder) {
    const vs = (visits ?? []) as { status: string | null }[]
    // Unknown (no flag) when nothing records it either way — most work orders have no visits marked
    worksComplete = ['works_complete', 'invoice_received'].includes(alloc.workOrder.status ?? '') ? true
      : vs.length > 0 ? vs.every(v => v.status === 'complete') : null
  }
  const reading = bill.ai_reading as { less_paid?: number | null } | null
  return {
    bill: { ...bill, less_paid: reading?.less_paid ?? null },
    allocation: alloc.allocation,
    others: (others ?? []) as OtherBill[],
    trade: (trade as CheckContext['trade']) ?? null,
    verifiedAccount: (account as CheckContext['verifiedAccount']) ?? null,
    worksComplete,
  }
}

/** Works the checks out again and saves them on the bill */
export async function refreshFlags(db: SupabaseClient, bill: Bill): Promise<BillFlag[]> {
  const flags = computeFlags(await loadCheckContext(db, bill))
  await db.from('bills').update({ flags, updated_at: new Date().toISOString() }).eq('tenant_id', bill.tenant_id).eq('id', bill.id)
  return flags
}

/** Re-checks the other bills a change could affect (same work order or trade), so their flags stay true */
export async function refreshRelated(db: SupabaseClient, bill: Pick<Bill, 'id' | 'tenant_id' | 'work_order_id' | 'trade_id'>): Promise<void> {
  const ors: string[] = []
  if (bill.work_order_id) ors.push(`work_order_id.eq.${bill.work_order_id}`)
  if (bill.trade_id) ors.push(`trade_id.eq.${bill.trade_id}`)
  if (!ors.length) return
  const { data } = await db.from('bills').select('*').eq('tenant_id', bill.tenant_id).neq('id', bill.id).in('status', ['needs_matching', 'received', 'approved']).or(ors.join(',')).limit(50)
  for (const other of (data ?? []) as Bill[]) await refreshFlags(db, other)
}
