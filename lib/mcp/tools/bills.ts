import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import type { PermissionKey } from '@/lib/permissions/catalogue'
import { permissionLevel, refusalMessage } from '@/lib/permissions/resolve'
import { billTotals, getBillDetail, listBills, type BillRow, type BillTab } from '@/lib/bills/list'
import { approveBill, BillError, declineBill, editBill, holdBill, reopenBill, setBillMatch } from '@/lib/bills/decide'
import { jobCosts, JobCostsError, type JobCosts } from '@/lib/bills/costs'
import { ACKNOWLEDGE_FLAGS, BILL_KIND_LABELS, BILL_STATUS_LABELS, DECLINE_REASONS, OVER_ALLOCATION_REASONS, type Bill, type OverAllocationReason } from '@/lib/bills/types'
import { maskAccount } from '@/lib/bills/bank'
import { isToolResult, jobFromArgs } from '@/lib/mcp/tools/excess'

// Bills by voice (tech spec §28.8): trade and supplier invoices — what needs
// approving and what's due, one invoice with its checks, and approving,
// declining, holding or correcting one. The same lib/bills functions as the
// Bills to pay screen, with the same rules: nothing over allocation without
// a reason, the "checked" flags ticked, and bank details never approved from
// here (the Bank details screen only). Plus the job's costs and margin.

const db = (ctx: McpContext) => ctx.supabase as unknown as SupabaseClient
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const money = (n: number | null | undefined) => (n == null ? 'no amount' : `$${Number(n).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
const day = (iso: string | null) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }) : 'no date')

/** Reading bills is admin-only like the screen: refused below "allowed" */
async function mayRead(ctx: McpContext, action: PermissionKey): Promise<McpToolResult | null> {
  const level = await permissionLevel(ctx.tenantId, ctx.userId, action, ctx.supabase)
  return level === 'allowed' ? null : { text: refusalMessage(action, level), isError: true }
}

const who = (b: Pick<BillRow, 'trade_name' | 'supplier_name'>) => b.trade_name ?? b.supplier_name ?? 'Unknown sender'
const amountOf = (b: Pick<Bill, 'amount_to_pay' | 'amount_inc_gst'>) => b.amount_to_pay ?? b.amount_inc_gst

function dueWords(b: BillRow): string {
  if (b.kind === 'deposit' && b.status === 'received') return 'deposit, pay now'
  if (b.days_left == null) return 'no pay-by date'
  if (b.days_left < 0) return `${-b.days_left} day${b.days_left === -1 ? '' : 's'} past pay-by`
  if (b.days_left === 0) return 'pay by today'
  return `pay by ${day(b.pay_by)} (${b.days_left} day${b.days_left === 1 ? '' : 's'})`
}

/** One spoken line for a bill */
export function billLine(b: BillRow): string {
  const flags = b.flags.filter(f => f.severity !== 'info')
  return [
    `${who(b)} ${money(amountOf(b))} ${BILL_KIND_LABELS[b.kind].toLowerCase()}`,
    b.invoice_number ? ` #${b.invoice_number}` : '',
    b.job_number ? ` on ${b.job_number}${b.address ? ` (${b.address})` : ''}` : ' — not on a job yet',
    `, ${dueWords(b)}`,
    b.on_hold ? ', on hold' : '',
    b.auto_approved && b.status !== 'received' ? ', approved by itself' : '',
    flags.length ? ` — ${flags.map(f => f.message).join(' ')}` : b.status === 'received' ? ' — checks pass' : '',
  ].join('')
}

const STATUS_TABS: Record<string, BillTab> = {
  to_approve: 'received', needs_job: 'needs_matching', approved: 'approved', declined: 'rejected', paid: 'paid', all: 'all',
}

export const listBillsTool: McpTool = {
  name: 'list_bills',
  title: 'List bills to pay',
  description: [
    'Trade and supplier invoices that came in by email (Bills to pay): what needs approving, what\'s approved and waiting to be paid, what\'s due when, and any checks that failed (over allocation, possible duplicate, bank details changed…).',
    'Use for "what invoices need approving", "what\'s due this week", "any bills for 12 Smith St". Defaults to the ones needing approval. Each comes with its bill_id for get_bill and decide_bill.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: Object.keys(STATUS_TABS), description: 'to_approve (default), needs_job (couldn\'t be matched to a job), approved, declined, paid, or all.' },
      job_number: { type: 'string', description: 'Only this job\'s invoices.' },
      trade: { type: 'string', description: 'Only invoices from a trade or supplier whose name contains this.' },
      due_within_days: { type: 'number', description: 'Only ones to pay within this many days (overdue included).' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const refused = await mayRead(ctx, 'bills.approve')
    if (refused) return refused
    const status = str(args.status) || 'to_approve'
    const tab = STATUS_TABS[status] ?? 'received'
    let jobId: string | null = null
    if (str(args.job_number)) {
      const job = await jobFromArgs(args, ctx)
      if (isToolResult(job)) return job
      jobId = job.id
    }
    let bills = await listBills(db(ctx), ctx.tenantId, tab, { jobId })
    const trade = str(args.trade).toLowerCase()
    if (trade) bills = bills.filter(b => who(b).toLowerCase().includes(trade))
    const within = typeof args.due_within_days === 'number' ? args.due_within_days : null
    if (within != null) bills = bills.filter(b => b.days_left != null && b.days_left <= within)
    const totals = await billTotals(db(ctx), ctx.tenantId)
    const shown = bills.slice(0, 25)
    const heading = bills.length
      ? `${bills.length} ${status === 'to_approve' ? 'waiting for approval' : status === 'needs_job' ? 'not matched to a job' : status === 'all' ? 'invoices' : status}${bills.length > shown.length ? ` (first ${shown.length})` : ''}:`
      : `No invoices ${status === 'to_approve' ? 'waiting for approval' : status === 'needs_job' ? 'waiting to be matched' : status === 'all' ? 'found' : status}${jobId || trade || within != null ? ' for that' : ''}.`
    const summary = `Overall: ${totals.needsApproval} to approve, ${totals.needsMatching} to match to a job, ${totals.approvedCount} approved waiting to pay (${money(totals.approvedToPay)}); due this week ${money(totals.dueThisWeek)}${totals.overdue ? `, past pay-by ${money(totals.overdue)}` : ''}.`
    return {
      text: [heading, ...shown.map(b => `- ${billLine(b)}`), '', summary].join('\n'),
      data: {
        totals,
        bills: shown.map(b => ({
          bill_id: b.id, from: who(b), invoice_number: b.invoice_number, kind: b.kind, status: b.status, on_hold: b.on_hold,
          amount_inc_gst: b.amount_inc_gst, amount_to_pay: amountOf(b), job_number: b.job_number, address: b.address,
          work_order: b.work_order_ref, pay_by: b.pay_by, days_left: b.days_left, flags: b.flags.map(f => ({ code: f.code, severity: f.severity, message: f.message })),
        })),
      },
    }
  },
}

export const getBillTool: McpTool = {
  name: 'get_bill',
  title: 'Get bill',
  description: [
    'One trade or supplier invoice (bill_id from list_bills): who it\'s from, amounts, the job and work order it\'s on, the allocation and what\'s been invoiced against it, each check, pay-by date, and what was found on the job agreeing to a higher amount when it\'s over.',
    'Read the failed checks to the owner before asking to approve.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { bill_id: { type: 'string', description: 'From list_bills.' } },
    required: ['bill_id'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const refused = await mayRead(ctx, 'bills.approve')
    if (refused) return refused
    const id = str(args.bill_id)
    if (!id) return { text: 'Which invoice? Use list_bills to find it.', isError: true }
    const detail = await getBillDetail(db(ctx), ctx.tenantId, id, { showBank: false })
    if (!detail) return { text: 'That invoice wasn\'t found.', isError: true }
    const b = detail.bill
    const a = b.allocation
    const lines = [
      `${who(b)} — ${BILL_KIND_LABELS[b.kind]} invoice${b.invoice_number ? ` #${b.invoice_number}` : ''}, ${money(b.amount_inc_gst)} inc GST${b.amount_to_pay != null && b.amount_to_pay !== b.amount_inc_gst ? ` (paying ${money(b.amount_to_pay)})` : ''}. ${BILL_STATUS_LABELS[b.status]}${b.on_hold ? ', on hold' : ''}.`,
      b.job_number ? `On ${b.job_number}${b.address ? `, ${b.address}` : ''}${b.work_order_ref ? `, work order ${b.work_order_ref}` : ' (no work order)'}.` : 'Not on a job yet.',
      a ? `Allocation ${a.allocation != null ? money(a.allocation) : 'not set'}; invoiced on the work order ${money(a.invoiced)} before GST${a.remaining != null ? (a.remaining < 0 ? `, ${money(-a.remaining)} over` : `, ${money(a.remaining)} left`) : ''}.` : '',
      `Received ${day(b.received_at.slice(0, 10))}; ${dueWords(b)}${b.stated_due_date ? ` (the invoice says ${day(b.stated_due_date)})` : ''}.`,
      b.description ? `For: ${b.description}` : '',
      b.flags.length ? 'Checks:' : 'All checks pass.',
      ...b.flags.map(f => `- ${f.severity === 'block' ? 'Must sort: ' : f.severity === 'warn' ? 'Check: ' : ''}${f.message}${ACKNOWLEDGE_FLAGS.includes(f.code) ? ` (approving needs "checked: ${f.code}")` : ''}`),
      detail.verifiedAccount ? `Paid to the verified account ${detail.verifiedAccount.bank ?? ''} ${maskAccount(detail.verifiedAccount.account)}.` : 'No verified bank account for this trade — approve one on the Bank details screen.',
      detail.pendingBankChange ? `New bank details waiting for approval in the app${detail.pendingBankChange.is_change ? ' — they differ from the saved account; confirm by phone on the number on file before approving' : ''}.` : '',
      ...(b.support?.items?.length ? ['Found on the job about a higher amount:', ...b.support.items.slice(0, 4).map(s => `- ${s.source === 'work_order' ? 'work order' : s.source}${s.date ? ` ${s.date.slice(0, 10)}` : ''}${s.from ? ` from ${s.from}` : ''}: "${s.quote}"`)] : []),
      ...(b.support && !b.support.items?.length && b.flags.some(f => f.code === 'over_allocation') ? ['Nothing found on the job agreeing to a higher amount.'] : []),
      b.decline_reason ? `Declined: ${b.decline_reason}.` : '',
      b.decision_note ? `Note: ${b.decision_note}` : '',
    ].filter(Boolean)
    return {
      text: lines.join('\n'),
      data: {
        bill_id: b.id, from: who(b), status: b.status, kind: b.kind, on_hold: b.on_hold, invoice_number: b.invoice_number,
        amount_inc_gst: b.amount_inc_gst, amount_to_pay: amountOf(b), job_number: b.job_number, work_order: b.work_order_ref,
        allocation: a, pay_by: b.pay_by, flags: b.flags, needs_checked: b.flags.filter(f => ACKNOWLEDGE_FLAGS.includes(f.code)).map(f => f.code),
        over_allocation: b.flags.some(f => f.code === 'over_allocation'), siblings: detail.siblings.map(s => ({ bill_id: s.id, invoice_number: s.invoice_number, status: s.status, amount: amountOf(s) })),
      },
    }
  },
}

const DECISIONS = ['approve', 'decline', 'hold', 'release', 'undo', 'set_amount', 'move'] as const
type Decision = typeof DECISIONS[number]

export const decideBillTool: McpTool = {
  name: 'decide_bill',
  title: 'Decide bill',
  description: [
    'Approves, declines, holds or corrects a trade or supplier invoice (bill_id from list_bills).',
    'approve: if it\'s over the allocation, over_allocation_reason is required (variation — IRC then adds a to-do to claim it from the insurer; scope_change; absorb — we wear it); flags marked as needing "checked" (possible duplicate, deposit not taken off, couldn\'t read) must be listed in checked after the owner confirms they looked.',
    'decline: give a reason. hold / release: put it on hold or take it off. undo: back to needing approval. set_amount: change the amount to pay (inc GST). move: put it on another job (job_number, optional work_order_ref).',
    'Bank details are never approved here. Read back what will happen and get a clear yes first.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      bill_id: { type: 'string', description: 'From list_bills.' },
      decision: { type: 'string', enum: [...DECISIONS] },
      over_allocation_reason: { type: 'string', enum: [...OVER_ALLOCATION_REASONS], description: 'For approving one over its allocation.' },
      checked: { type: 'array', items: { type: 'string', enum: [...ACKNOWLEDGE_FLAGS] }, description: 'Flags the owner says they checked.' },
      reason: { type: 'string', description: `Why it's declined, e.g. ${DECLINE_REASONS.slice(0, 3).map(r => `"${r}"`).join(', ')}.` },
      amount: { type: 'number', description: 'For set_amount: the amount to pay, inc GST.' },
      job_number: { type: 'string', description: 'For move.' },
      work_order_ref: { type: 'string', description: 'For move: the work order on that job, e.g. WO-IRC1001-2.' },
      note: { type: 'string', description: 'Optional note kept with the decision.' },
    },
    required: ['bill_id', 'decision'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  permission: 'bills.approve',

  async run(args, ctx): Promise<McpToolResult> {
    const billId = str(args.bill_id)
    const decision = args.decision as Decision
    if (!billId) return { text: 'Which invoice? Use list_bills to find it.', isError: true }
    if (!DECISIONS.includes(decision)) return { text: `Decision must be one of ${DECISIONS.join(', ')}.`, isError: true }
    const base = { tenantId: ctx.tenantId, userId: ctx.userId, billId }
    const note = str(args.note) || null
    try {
      let saved: Bill
      let text: string
      switch (decision) {
        case 'approve': {
          const reason = str(args.over_allocation_reason)
          const overAllocationReason = (OVER_ALLOCATION_REASONS as readonly string[]).includes(reason) ? reason as OverAllocationReason : null
          const checked = Array.isArray(args.checked) ? args.checked.filter((c): c is string => typeof c === 'string') : []
          saved = await approveBill(db(ctx), { ...base, overAllocationReason, note, acknowledged: checked })
          text = `Approved: ${saved.supplier_name ?? 'the invoice'}${saved.invoice_number ? ` #${saved.invoice_number}` : ''}, ${money(amountOf(saved))}, to pay by ${day(saved.pay_by)}.`
          if (saved.variation_card_id) text += ' A to-do to claim the variation from the insurer is on the action cards.'
          break
        }
        case 'decline': {
          const reason = str(args.reason)
          if (!reason) return { text: 'Why is it declined?', isError: true }
          saved = await declineBill(db(ctx), { ...base, reason, note })
          text = `Declined: ${reason}. The trade hasn't been told — a reply can be sent from the bill in the app, or by email.`
          break
        }
        case 'hold':
        case 'release':
          saved = await holdBill(db(ctx), { ...base, onHold: decision === 'hold', note })
          text = decision === 'hold' ? 'On hold — it won\'t be paid until it\'s released.' : 'Taken off hold.'
          break
        case 'undo': {
          const wasAuto = (await db(ctx).from('bills').select('auto_approved, status').eq('tenant_id', ctx.tenantId).eq('id', base.billId).maybeSingle()).data as { auto_approved?: boolean; status: string } | null
          saved = await reopenBill(db(ctx), { ...base, reason: str(args.note) || null })
          text = `Back to ${saved.status === 'needs_matching' ? 'needing a job' : 'needing approval'}.${wasAuto?.auto_approved && wasAuto.status === 'approved' ? ' It had approved itself, so auto-approve for that trade is now off.' : ''}`
          break
        }
        case 'set_amount': {
          const amount = typeof args.amount === 'number' ? args.amount : NaN
          if (!(amount > 0)) return { text: 'What amount should be paid (inc GST)?', isError: true }
          saved = await editBill(db(ctx), { ...base, edit: { amount_to_pay: amount } })
          text = `Amount to pay changed to ${money(amount)}.`
          break
        }
        case 'move': {
          const job = await jobFromArgs(args, ctx)
          if (isToolResult(job)) return job
          let workOrderId: string | null = null
          const ref = str(args.work_order_ref)
          if (ref) {
            const { data: wo } = await db(ctx).from('work_orders').select('id').eq('tenant_id', ctx.tenantId).eq('job_id', job.id).ilike('work_order_ref', ref).maybeSingle()
            if (!wo) return { text: `No work order ${ref} on ${job.job_number}.`, isError: true }
            workOrderId = (wo as { id: string }).id
          }
          saved = await setBillMatch(db(ctx), { ...base, jobId: job.id, workOrderId })
          text = `Moved to ${job.job_number}${ref ? `, ${ref}` : ''}.`
          break
        }
      }
      const flags = saved.flags.filter(f => f.severity === 'block')
      if (decision !== 'approve' && decision !== 'decline' && flags.length) text += ` Still to sort before approving: ${flags.map(f => f.message).join(' ')}`
      return { text, data: { bill_id: saved.id, status: saved.status, on_hold: saved.on_hold, amount_to_pay: amountOf(saved), variation_card_id: saved.variation_card_id ?? null } }
    } catch (err) {
      if (err instanceof BillError) return { text: err.message, isError: true }
      throw err
    }
  },
}

/** Spoken summary of a job's costs */
export function costsText(jobNumber: string, c: JobCosts): string {
  const m = c.margin
  return [
    `${jobNumber}, before GST: quoted ${money(c.money_in.quoted)}, invoiced to the insurer ${money(c.money_in.invoiced)}, paid ${money(c.money_in.paid)}.`,
    `Costs: allocated ${money(c.money_out.allocated)}, trades invoiced ${money(c.money_out.invoiced)}, paid ${money(c.money_out.paid)}; expected cost ${money(c.money_out.expected)}.`,
    m.expected != null ? `Expected margin ${money(m.expected)}${m.expected_pct != null ? ` (${m.expected_pct}%)` : ''}.` : 'No approved quote yet, so no expected margin.',
    m.actual != null ? `Margin so far ${money(m.actual)}${m.actual_pct != null ? ` (${m.actual_pct}%)` : ''}.` : '',
    ...c.work_orders.map(w => `- ${w.trade_name ?? w.work_order_ref ?? 'Work order'}: allocated ${money(w.allocation)}, invoiced ${money(w.invoiced)}${w.difference != null && w.difference < 0 ? ` — ${money(-w.difference)} over` : ''}${w.final_in ? ', final in' : ''}`),
    c.other_bills.count ? `- Suppliers and other bills: ${money(c.other_bills.invoiced)}` : '',
    c.waiting_approval ? `${c.waiting_approval} invoice${c.waiting_approval === 1 ? '' : 's'} on the job waiting for approval.` : '',
  ].filter(Boolean).join('\n')
}

export const getJobCostsTool: McpTool = {
  name: 'get_job_costs',
  title: 'Get job costs',
  description: 'A job\'s costs and margin (profit and loss), before GST: the approved quote and what\'s been invoiced to and paid by the insurer, each work order\'s allocation against what the trade has invoiced (over or under), supplier bills, and the expected and actual margin.',
  inputSchema: {
    type: 'object',
    properties: { job_number: { type: 'string', description: 'e.g. IRC1001' } },
    required: ['job_number'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const refused = await mayRead(ctx, 'financials.view')
    if (refused) return refused
    const job = await jobFromArgs(args, ctx)
    if (isToolResult(job)) return job
    try {
      const costs = await jobCosts(db(ctx), ctx.tenantId, job.id)
      return { text: costsText(job.job_number, costs), data: { job_number: job.job_number, ...costs } }
    } catch (err) {
      if (err instanceof JobCostsError) return { text: err.message, isError: true }
      throw err
    }
  },
}
