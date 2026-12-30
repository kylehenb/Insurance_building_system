import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import type { PermissionKey } from '@/lib/permissions/catalogue'
import { permissionLevel, refusalMessage } from '@/lib/permissions/resolve'
import { cancelRun, createRun, getRun, listRuns, loadPaymentSettings, markRunPaid, removeLine, runCandidates, RunError, type PaymentRun } from '@/lib/bills/runs'
import { sendRemittances } from '@/lib/bills/remittance'
import { perthDay } from '@/lib/bills/dates'
import { payableAmount } from '@/lib/bills/types'

// Payment runs by voice and chat (tech spec §28.9): what's ready to pay, the
// runs and what's in them, making a run, marking it paid, cancelling or
// taking a trade out, and sending remittances. The same lib/bills/runs.ts
// functions as the Payment runs screens, with the same checks (only verified
// accounts, a bill in one run only). The ABA file itself is downloaded on the
// screen (phone or computer) and uploaded to NAB there — never by voice.

const db = (ctx: McpContext) => ctx.supabase as unknown as SupabaseClient
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const money = (n: number | null | undefined) => (n == null ? 'no amount' : `$${Number(n).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
const day = (iso: string | null) => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }) : 'no date')
const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v)
const has = (name: string | null | undefined, q: string) => !!name && name.toLowerCase().includes(q.toLowerCase())

const STATUS_WORDS: Record<PaymentRun['status'], string> = {
  draft: 'made, ABA file not downloaded yet', exported: 'ABA file downloaded, not marked paid', paid: 'paid', cancelled: 'cancelled',
}

async function mayRead(ctx: McpContext, action: PermissionKey): Promise<McpToolResult | null> {
  const level = await permissionLevel(ctx.tenantId, ctx.userId, action, ctx.supabase)
  return level === 'allowed' ? null : { text: refusalMessage(action, level), isError: true }
}

/** A run by its number (what people say), or the latest open one */
async function findRun(ctx: McpContext, args: Record<string, unknown>): Promise<PaymentRun | McpToolResult> {
  const runs = await listRuns(db(ctx), ctx.tenantId)
  const n = Number(args.run_number)
  const run = Number.isFinite(n) && n > 0 ? runs.find(r => r.run_number === n) : runs.find(r => r.status === 'draft' || r.status === 'exported')
  if (!run) return { text: Number.isFinite(n) && n > 0 ? `There's no payment run ${n}.` : 'There\'s no open payment run. Say which run number.', isError: true }
  return run
}
const isResult = (v: unknown): v is McpToolResult => !!v && typeof v === 'object' && 'text' in v

const failed = (err: unknown): McpToolResult => {
  if (err instanceof RunError) return { text: err.message, isError: true }
  throw err
}

export const listPaymentRunsTool: McpTool = {
  name: 'list_payment_runs',
  title: 'Payment runs and what\'s ready to pay',
  description: [
    'Approved trade and supplier invoices ready to pay by a day, and the payment runs (open ones first). Use for "what\'s due to pay Friday", "what\'s in this week\'s run", "has the last run been paid".',
    'pay_date (YYYY-MM-DD, default today): invoices due by then, and every deposit, count as due. Each invoice that can\'t be paid says why (no verified bank account, on hold, bank details changed).',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { pay_date: { type: 'string', description: 'The day to pay, YYYY-MM-DD. Default today.' } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const refused = await mayRead(ctx, 'bills.pay')
    if (refused) return refused
    const payDate = isDate(str(args.pay_date)) ? str(args.pay_date) : perthDay(new Date())
    const [candidates, runs, settings] = await Promise.all([runCandidates(db(ctx), ctx.tenantId, payDate), listRuns(db(ctx), ctx.tenantId), loadPaymentSettings(db(ctx), ctx.tenantId)])
    const ready = candidates.filter(c => !c.problem)
    const due = ready.filter(c => c.due)
    const blocked = candidates.filter(c => c.problem)
    const open = runs.filter(r => r.status === 'draft' || r.status === 'exported')
    const recent = runs.filter(r => r.status === 'paid').slice(0, 3)
    const lines: string[] = []
    lines.push(due.length
      ? `Due to pay by ${day(payDate)}: ${due.length} invoice${due.length === 1 ? '' : 's'}, ${money(due.reduce((s, c) => s + payableAmount(c), 0))} — ${due.map(c => `${c.trade_name ?? c.supplier_name ?? 'unknown'} ${money(payableAmount(c))}${c.invoice_number ? ` #${c.invoice_number}` : ''}`).join('; ')}.`
      : `Nothing due to pay by ${day(payDate)}.`)
    const later = ready.length - due.length
    if (later) lines.push(`${later} more approved and not due yet.`)
    if (blocked.length) lines.push(`Can't be paid yet: ${blocked.map(c => `${c.trade_name ?? c.supplier_name ?? 'unknown'} ${money(payableAmount(c))} — ${c.problem}`).join(' ')}`)
    for (const r of open) lines.push(`Run ${r.run_number}: ${money(r.total)} to ${r.line_count} trade${r.line_count === 1 ? '' : 's'}, pay ${day(r.pay_date)}, ${STATUS_WORDS[r.status]}.`)
    for (const r of recent) lines.push(`Run ${r.run_number}: ${money(r.total)} paid ${day(r.paid_at)}, remittances ${r.remittances_sent} of ${r.line_count} sent.`)
    if (!settings.saved) lines.push('The NAB payment settings aren\'t filled in yet, so no ABA file can be made until they are (Payment runs screen).')
    return {
      text: lines.join('\n'),
      data: {
        pay_date: payDate,
        due: due.map(c => ({ bill_id: c.id, trade: c.trade_name ?? c.supplier_name, amount: payableAmount(c), invoice_number: c.invoice_number, pay_by: c.pay_by, job_number: c.job_number })),
        not_due: ready.filter(c => !c.due).map(c => ({ bill_id: c.id, trade: c.trade_name ?? c.supplier_name, amount: payableAmount(c), pay_by: c.pay_by })),
        blocked: blocked.map(c => ({ bill_id: c.id, trade: c.trade_name ?? c.supplier_name, amount: payableAmount(c), problem: c.problem })),
        runs: runs.slice(0, 10).map(r => ({ run_number: r.run_number, status: r.status, total: r.total, pay_date: r.pay_date, paid_at: r.paid_at, trades: r.line_count, remittances_sent: r.remittances_sent })),
        settings_saved: settings.saved,
      },
    }
  },
}

export const getPaymentRunTool: McpTool = {
  name: 'get_payment_run',
  title: 'What\'s in a payment run',
  description: 'One payment run: each trade, the amount, the invoices and jobs, where it\'s up to, and whether each remittance has gone. run_number from list_payment_runs; leave it out for the open run.',
  inputSchema: {
    type: 'object',
    properties: { run_number: { type: 'number', description: 'The run\'s number. Default: the open run.' } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const refused = await mayRead(ctx, 'bills.pay')
    if (refused) return refused
    const found = await findRun(ctx, args)
    if (isResult(found)) return found
    const { run, lines } = await getRun(db(ctx), ctx.tenantId, found.id)
    const remit = (s: string) => ({ not_sent: 'remittance not sent', sending: 'remittance sending', sent: 'remittance sent', failed: 'remittance failed', no_email: 'no email address for the remittance' }[s] ?? s)
    return {
      text: [
        `Run ${run.run_number}: ${money(run.total)}, pay ${day(run.pay_date)}, ${STATUS_WORDS[run.status]}${run.status === 'paid' ? ` on ${day(run.paid_at)}` : ''}.`,
        ...lines.map(l => `- ${l.trade_name ?? 'A trade'} ${money(l.amount)} for ${l.bills.map(b => `${b.invoice_number ? `#${b.invoice_number}` : 'an invoice'}${b.job_number ? ` (${b.job_number})` : ''}`).join(', ')}${run.status === 'paid' ? `, ${remit(l.remittance_status)}${l.trade_email && ['not_sent', 'failed'].includes(l.remittance_status) ? ` (goes to ${l.trade_email})` : ''}` : ''}`),
        run.status === 'draft' ? 'Next: download the ABA file on the Payment runs screen and upload it to NAB.' : run.status === 'exported' ? 'Next: once NAB has paid it, mark it paid.' : '',
      ].filter(Boolean).join('\n'),
      data: {
        run_number: run.run_number, status: run.status, total: run.total, pay_date: run.pay_date, paid_at: run.paid_at,
        lines: lines.map(l => ({ trade: l.trade_name, amount: l.amount, invoices: l.bills.map(b => ({ invoice_number: b.invoice_number, job_number: b.job_number, amount: payableAmount(b) })), remittance: l.remittance_status, remittance_email: l.trade_email })),
      },
    }
  },
}

export const createPaymentRunTool: McpTool = {
  name: 'create_payment_run',
  title: 'Make a payment run',
  description: [
    'Makes a payment run of approved invoices to pay on a day: by default every invoice due by then (and every deposit) that can be paid. One payment per trade, to their verified bank account only.',
    'which: "due" (default) or "all" approved; trades: only these trades (names, partly is fine); leave_out: trades to leave out. Read back the trades and total from list_payment_runs and get a yes first.',
    'The ABA file is then downloaded on the Payment runs screen and uploaded to NAB — not by voice.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      pay_date: { type: 'string', description: 'The day to pay, YYYY-MM-DD. Default today.' },
      which: { type: 'string', enum: ['due', 'all'], description: 'due (default): due by the pay day, plus deposits. all: every approved invoice that can be paid.' },
      trades: { type: 'array', items: { type: 'string' }, description: 'Only these trades.' },
      leave_out: { type: 'array', items: { type: 'string' }, description: 'Trades to leave out.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  permission: 'bills.pay',

  async run(args, ctx): Promise<McpToolResult> {
    const payDate = isDate(str(args.pay_date)) ? str(args.pay_date) : perthDay(new Date())
    const only = Array.isArray(args.trades) ? args.trades.map(str).filter(Boolean) : []
    const skip = Array.isArray(args.leave_out) ? args.leave_out.map(str).filter(Boolean) : []
    const candidates = (await runCandidates(db(ctx), ctx.tenantId, payDate)).filter(c => !c.problem && (args.which === 'all' || c.due))
      .filter(c => !only.length || only.some(q => has(c.trade_name, q)))
      .filter(c => !skip.some(q => has(c.trade_name, q)))
    if (!candidates.length) return { text: `Nothing that can be paid matches${only.length ? ` ${only.join(', ')}` : ''} by ${day(payDate)}. Check list_payment_runs for what's waiting and why.`, isError: true }
    try {
      const { run, skipped } = await createRun(db(ctx), { tenantId: ctx.tenantId, userId: ctx.userId, payDate, billIds: candidates.map(c => c.id) })
      const { lines } = await getRun(db(ctx), ctx.tenantId, run.id)
      const settings = await loadPaymentSettings(db(ctx), ctx.tenantId)
      return {
        text: [
          `Payment run ${run.run_number} made: ${money(run.total)} to ${lines.map(l => `${l.trade_name ?? 'a trade'} ${money(l.amount)}`).join(', ')}, to pay ${day(payDate)}.`,
          skipped.length ? `Left out: ${skipped.map(s => s.reason).join(' ')}` : '',
          settings.saved ? 'Next: download the ABA file on the Payment runs screen and upload it to NAB.' : 'Fill in the NAB payment settings on the Payment runs screen, then download the ABA file there.',
        ].filter(Boolean).join(' '),
        data: { run_number: run.run_number, total: run.total, trades: lines.map(l => ({ trade: l.trade_name, amount: l.amount })), skipped },
      }
    } catch (err) {
      return failed(err)
    }
  },
}

export const updatePaymentRunTool: McpTool = {
  name: 'update_payment_run',
  title: 'Mark a payment run paid, cancel it or take a trade out',
  description: [
    'Changes a payment run: mark_paid (once NAB has paid the ABA file; its invoices become paid on paid_date, default today), cancel (the invoices go back to waiting), or remove_trade (take one trade out; a downloaded file must then be downloaded again).',
    'run_number from list_payment_runs (default: the open run). Read back the run, total and what will happen, and get a yes first. Mark paid only when the owner says the money has gone.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      run_number: { type: 'number', description: 'The run\'s number. Default: the open run.' },
      action: { type: 'string', enum: ['mark_paid', 'cancel', 'remove_trade'] },
      paid_date: { type: 'string', description: 'mark_paid: the day NAB paid it, YYYY-MM-DD. Default today.' },
      trade: { type: 'string', description: 'remove_trade: the trade\'s name.' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  permission: 'bills.pay',

  async run(args, ctx): Promise<McpToolResult> {
    const found = await findRun(ctx, args)
    if (isResult(found)) return found
    const base = { tenantId: ctx.tenantId, userId: ctx.userId, runId: found.id }
    try {
      if (args.action === 'mark_paid') {
        const paidDate = isDate(str(args.paid_date)) ? str(args.paid_date) : perthDay(new Date())
        const run = await markRunPaid(db(ctx), { ...base, paidDate })
        return { text: `Run ${run.run_number} (${money(run.total)}) marked paid on ${day(run.paid_at)}; its invoices are paid. Send the remittances with send_remittances when ready.`, data: { run_number: run.run_number, status: run.status } }
      }
      if (args.action === 'cancel') {
        const run = await cancelRun(db(ctx), base)
        return { text: `Run ${run.run_number} cancelled; its invoices are back waiting to be paid.`, data: { run_number: run.run_number, status: run.status } }
      }
      if (args.action === 'remove_trade') {
        const q = str(args.trade)
        if (!q) return { text: 'Which trade should come out?', isError: true }
        const { lines } = await getRun(db(ctx), ctx.tenantId, found.id)
        const matches = lines.filter(l => has(l.trade_name, q))
        if (matches.length !== 1) return { text: matches.length ? `More than one trade matches "${q}": ${matches.map(l => l.trade_name).join(', ')}.` : `No trade matching "${q}" is in run ${found.run_number}.`, isError: true }
        const run = await removeLine(db(ctx), { tenantId: ctx.tenantId, runId: found.id, lineId: matches[0].id })
        return {
          text: run.status === 'cancelled' ? `${matches[0].trade_name} was the only trade, so run ${run.run_number} is cancelled.` : `${matches[0].trade_name} taken out of run ${run.run_number}; it's now ${money(run.total)}${found.status === 'exported' ? ' — download the ABA file again before uploading' : ''}.`,
          data: { run_number: run.run_number, status: run.status, total: run.total },
        }
      }
      return { text: 'Say mark_paid, cancel or remove_trade.', isError: true }
    } catch (err) {
      return failed(err)
    }
  },
}

export const sendRemittancesTool: McpTool = {
  name: 'send_remittances',
  title: 'Send remittances',
  description: [
    'Emails each trade in a paid payment run a remittance advice (PDF of the invoices paid, the jobs, the amount and day) from the office mailbox, to the trade\'s accounts email, or its main email when it has none. Each trade is only ever sent one; failures can be tried again.',
    'run_number (default: the latest paid run with remittances not sent); trade: just this trade. Read back who will get one and at which address (get_payment_run) and get a yes first.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      run_number: { type: 'number', description: 'The run\'s number.' },
      trade: { type: 'string', description: 'Only this trade.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  permission: 'bills.remittance',

  async run(args, ctx): Promise<McpToolResult> {
    const runs = await listRuns(db(ctx), ctx.tenantId)
    const n = Number(args.run_number)
    const run = Number.isFinite(n) && n > 0 ? runs.find(r => r.run_number === n) : runs.find(r => r.status === 'paid' && r.remittances_sent < r.line_count)
    if (!run) return { text: Number.isFinite(n) && n > 0 ? `There's no payment run ${n}.` : 'Every paid run\'s remittances have gone.', isError: true }
    let lineId: string | null = null
    const q = str(args.trade)
    if (q) {
      const { lines } = await getRun(db(ctx), ctx.tenantId, run.id)
      const matches = lines.filter(l => has(l.trade_name, q))
      if (matches.length !== 1) return { text: matches.length ? `More than one trade matches "${q}".` : `No trade matching "${q}" is in run ${run.run_number}.`, isError: true }
      lineId = matches[0].id
    }
    try {
      const results = await sendRemittances(db(ctx), { tenantId: ctx.tenantId, userId: ctx.userId, runId: run.id, lineId })
      const sent = results.filter(r => r.status === 'sent')
      const bad = results.filter(r => r.status === 'failed' || r.status === 'no_email')
      const already = results.filter(r => r.status === 'skipped')
      return {
        text: [
          sent.length ? `Remittances sent to ${sent.map(r => r.trade_name).join(', ')}.` : 'No remittances sent.',
          bad.length ? `Not sent: ${bad.map(r => `${r.trade_name ?? 'a trade'} (${r.status === 'no_email' ? 'no email address — add one to the trade' : r.error})`).join(', ')}.` : '',
          already.length ? `${already.length} had already gone.` : '',
        ].filter(Boolean).join(' '),
        data: { run_number: run.run_number, results },
        isError: !sent.length && bad.length > 0,
      }
    } catch (err) {
      return failed(err)
    }
  },
}
