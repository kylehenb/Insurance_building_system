import type { SupabaseClient } from '@supabase/supabase-js'
import { abaSettingsProblems, buildAba, lodgementRef, type AbaSettings } from './aba'
import { normaliseAccount, normaliseBsb, sameAccount } from './bank'
import { refreshFlags } from './checks'
import { decorate, listBills, type BillRow } from './list'
import { payableAmount, type Bill } from './types'

// Payment runs (tech spec §28.9): approved bills put together for one day's
// payment, one line per trade, paid to the trade's verified account only.
// draft → exported (the NAB ABA file downloaded) → paid (bills marked paid,
// remittances can go); cancelled releases the bills.

export type RunStatus = 'draft' | 'exported' | 'paid' | 'cancelled'

export interface PaymentRun {
  id: string
  tenant_id: string
  run_number: number
  status: RunStatus
  pay_date: string
  total: number
  note: string | null
  created_by: string | null
  created_at: string
  exported_at: string | null
  export_count: number
  paid_at: string | null
  marked_paid_at: string | null
  cancelled_at: string | null
}

export interface RunLine {
  id: string
  run_id: string
  trade_id: string
  bill_ids: string[]
  amount: number
  bsb: string
  account_number: string
  account_name: string
  lodgement_ref: string
  remittance_status: 'not_sent' | 'sending' | 'sent' | 'failed' | 'no_email'
  remittance_sent_at: string | null
  remittance_error: string | null
  remittance_communication_id: string | null
}

export interface PaymentSettings extends AbaSettings {
  tenant_id: string
  updated_at: string | null
}

export class RunError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

const round2 = (n: number) => Math.round(n * 100) / 100
const BANK_FLAGS = ['bank_changed', 'bank_unverified']

// ── Settings ────────────────────────────────────────────────────────────

/** The tenant's payment settings, or a starting point from the company's own bank details */
export async function loadPaymentSettings(db: SupabaseClient, tenantId: string): Promise<PaymentSettings & { saved: boolean }> {
  const { data } = await db.from('payment_settings').select('*').eq('tenant_id', tenantId).maybeSingle()
  if (data) return { ...(data as PaymentSettings), saved: true }
  const { data: t } = await db.from('tenants').select('name, trading_name, bsb, account_number').eq('id', tenantId).maybeSingle()
  const tenant = t as { name: string | null; trading_name: string | null; bsb: string | null; account_number: string | null } | null
  const name = (tenant?.trading_name || tenant?.name || '').toUpperCase()
  return {
    tenant_id: tenantId, bank_code: 'NAB', apca_id: '', user_name: name.slice(0, 26), from_bsb: normaliseBsb(tenant?.bsb) ?? '',
    from_account: normaliseAccount(tenant?.account_number) ?? '', remitter_name: name.slice(0, 16), description: 'CREDITORS',
    self_balancing: false, updated_at: null, saved: false,
  }
}

export async function savePaymentSettings(db: SupabaseClient, tenantId: string, userId: string, input: Record<string, unknown>): Promise<PaymentSettings> {
  const str = (k: string) => (typeof input[k] === 'string' ? (input[k] as string).trim() : '')
  const row = {
    tenant_id: tenantId,
    bank_code: (str('bank_code') || 'NAB').toUpperCase(),
    apca_id: str('apca_id').replace(/\D/g, ''),
    user_name: str('user_name').slice(0, 26),
    from_bsb: normaliseBsb(str('from_bsb')) ?? str('from_bsb'),
    from_account: normaliseAccount(str('from_account')) ?? str('from_account'),
    remitter_name: str('remitter_name').slice(0, 16),
    description: (str('description') || 'CREDITORS').slice(0, 12),
    self_balancing: input.self_balancing === true,
    updated_at: new Date().toISOString(),
    updated_by: userId,
  }
  const problems = abaSettingsProblems(row)
  if (problems.length) throw new RunError(problems.join(' '))
  const { data, error } = await db.from('payment_settings').upsert(row, { onConflict: 'tenant_id' }).select('*').single()
  if (error) throw error
  return data as PaymentSettings
}

// ── What can go in a run ────────────────────────────────────────────────

export interface Candidate extends BillRow {
  /** Due by the run's date (deposits always) */
  due: boolean
  /** Why it can't be paid yet (null: it can) */
  problem: string | null
}

async function verifiedAccounts(db: SupabaseClient, tenantId: string, tradeIds: string[]) {
  if (!tradeIds.length) return new Map<string, { bsb: string; account_number: string; account_name: string | null }>()
  const { data } = await db.from('trade_bank_accounts').select('trade_id, bsb, account_number, account_name').eq('tenant_id', tenantId).in('trade_id', tradeIds)
  return new Map(((data ?? []) as { trade_id: string; bsb: string; account_number: string; account_name: string | null }[]).map(a => [a.trade_id, a]))
}

/** Pure: can this approved bill be paid now? Exported for tests. */
export function paymentProblem(b: Pick<Bill, 'status' | 'on_hold' | 'trade_id' | 'flags' | 'amount_to_pay' | 'amount_inc_gst' | 'payment_run_id'>, hasAccount: boolean): string | null {
  if (b.status !== 'approved') return 'Not approved.'
  if (b.payment_run_id) return 'Already in a payment run.'
  if (b.on_hold) return 'On hold.'
  if (!b.trade_id) return 'Not matched to a trade — add the supplier as a trade with bank details, or pay it by hand.'
  if (!hasAccount) return 'No verified bank account for this trade — approve one on the Bank details screen.'
  const bank = b.flags.find(f => BANK_FLAGS.includes(f.code))
  if (bank) return bank.message
  if (!(payableAmount(b) > 0)) return 'No amount to pay.'
  return null
}

/** Approved bills not in a run, with whether each is due by `payDate` and can be paid */
export async function runCandidates(db: SupabaseClient, tenantId: string, payDate: string): Promise<Candidate[]> {
  const bills = (await listBills(db, tenantId, 'approved')).filter(b => !b.payment_run_id)
  const accounts = await verifiedAccounts(db, tenantId, [...new Set(bills.map(b => b.trade_id).filter((t): t is string => !!t))])
  return bills.map(b => ({
    ...b,
    due: b.kind === 'deposit' || !b.pay_by || b.pay_by <= payDate,
    problem: paymentProblem(b, !!(b.trade_id && accounts.has(b.trade_id))),
  }))
}

// ── Making a run ────────────────────────────────────────────────────────

/** Pure: the bills grouped into one line per trade. Exported for tests. */
export function groupLines(
  bills: Pick<Bill, 'id' | 'trade_id' | 'invoice_number' | 'amount_to_pay' | 'amount_inc_gst'>[],
  accounts: Map<string, { bsb: string; account_number: string; account_name: string | null }>,
  tradeNames: Map<string, string>,
  runNumber: number,
) {
  const byTrade = new Map<string, typeof bills>()
  for (const b of bills) byTrade.set(b.trade_id!, [...(byTrade.get(b.trade_id!) ?? []), b])
  return [...byTrade.entries()].map(([tradeId, bs]) => {
    const acct = accounts.get(tradeId)!
    return {
      trade_id: tradeId,
      bill_ids: bs.map(b => b.id),
      amount: round2(bs.reduce((s, b) => s + payableAmount(b), 0)),
      bsb: acct.bsb,
      account_number: acct.account_number,
      account_name: (acct.account_name || tradeNames.get(tradeId) || 'Trade').slice(0, 32),
      lodgement_ref: lodgementRef(bs.map(b => b.invoice_number), runNumber),
    }
  })
}

export async function createRun(db: SupabaseClient, p: { tenantId: string; userId: string; payDate: string; billIds: string[]; note?: string | null }): Promise<{ run: PaymentRun; skipped: { bill_id: string; reason: string }[] }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.payDate)) throw new RunError('Choose the day to pay.')
  const ids = [...new Set(p.billIds)]
  if (!ids.length) throw new RunError('Pick the invoices to pay.')
  const { data } = await db.from('bills').select('*').eq('tenant_id', p.tenantId).in('id', ids)
  const bills = (data ?? []) as Bill[]
  // Checked again now, so a run never rests on stale flags (a bank change since approval)
  for (const b of bills) b.flags = await refreshFlags(db, b)
  const accounts = await verifiedAccounts(db, p.tenantId, [...new Set(bills.map(b => b.trade_id).filter((t): t is string => !!t))])
  const skipped: { bill_id: string; reason: string }[] = ids.filter(id => !bills.some(b => b.id === id)).map(id => ({ bill_id: id, reason: 'Not found.' }))
  const ok: Bill[] = []
  for (const b of bills) {
    const problem = paymentProblem(b, !!(b.trade_id && accounts.has(b.trade_id)))
    if (problem) skipped.push({ bill_id: b.id, reason: problem })
    else ok.push(b)
  }
  if (!ok.length) throw new RunError(`None of them can be paid: ${skipped.map(s => s.reason).filter((r, i, a) => a.indexOf(r) === i).join(' ')}`)

  const { data: trades } = await db.from('trades').select('id, business_name').eq('tenant_id', p.tenantId).in('id', [...new Set(ok.map(b => b.trade_id!))])
  const tradeNames = new Map(((trades ?? []) as { id: string; business_name: string }[]).map(t => [t.id, t.business_name]))

  // The next run number; two made at once: the second tries the next number
  let run: PaymentRun | null = null
  for (let attempt = 0; attempt < 3 && !run; attempt++) {
    const { data: last } = await db.from('payment_runs').select('run_number').eq('tenant_id', p.tenantId).order('run_number', { ascending: false }).limit(1).maybeSingle()
    const runNumber = ((last as { run_number: number } | null)?.run_number ?? 0) + 1
    const { data: inserted, error } = await db.from('payment_runs').insert({
      tenant_id: p.tenantId, run_number: runNumber, status: 'draft', pay_date: p.payDate, total: 0,
      note: p.note?.trim() || null, created_by: p.userId, export_count: 0,
    }).select('*').single()
    if (!error) run = inserted as PaymentRun
    else if (!/duplicate|unique/i.test(error.message)) throw error
  }
  if (!run) throw new RunError('A run couldn\'t be started — try again.', 409)

  // Claim the bills: only ones still approved and in no run move into this one
  const { data: claimed } = await db.from('bills').update({ payment_run_id: run.id, updated_at: new Date().toISOString() })
    .eq('tenant_id', p.tenantId).in('id', ok.map(b => b.id)).eq('status', 'approved').is('payment_run_id', null).select('id')
  const claimedIds = new Set(((claimed ?? []) as { id: string }[]).map(c => c.id))
  for (const b of ok.filter(b => !claimedIds.has(b.id))) skipped.push({ bill_id: b.id, reason: 'Changed while the run was being made.' })
  const inRun = ok.filter(b => claimedIds.has(b.id))
  if (!inRun.length) {
    await db.from('payment_runs').delete().eq('tenant_id', p.tenantId).eq('id', run.id)
    throw new RunError('Those invoices changed while the run was being made — have another look.', 409)
  }

  const lines = groupLines(inRun, accounts, tradeNames, run.run_number)
  const { error: lineErr } = await db.from('payment_run_lines').insert(lines.map(l => ({ ...l, tenant_id: p.tenantId, run_id: run!.id, remittance_status: 'not_sent' })))
  if (lineErr) {
    await db.from('bills').update({ payment_run_id: null }).eq('tenant_id', p.tenantId).eq('payment_run_id', run.id)
    await db.from('payment_runs').delete().eq('tenant_id', p.tenantId).eq('id', run.id)
    throw lineErr
  }
  const total = round2(lines.reduce((s, l) => s + l.amount, 0))
  await db.from('payment_runs').update({ total }).eq('tenant_id', p.tenantId).eq('id', run.id)
  return { run: { ...run, total }, skipped }
}

/** Where a trade's remittance goes: its accounts email(s), or its main email when it has none. '' when it has neither. */
export function remittanceTo(trade: { accounts_email?: string | null; contact_email?: string | null } | null | undefined): string {
  const list = (v?: string | null) => (v ?? '').split(/[,;]/).map(e => e.trim()).filter(Boolean)
  const accounts = list(trade?.accounts_email)
  return accounts.length ? accounts.join(', ') : list(trade?.contact_email)[0] ?? ''
}

// ── One run ─────────────────────────────────────────────────────────────

export interface RunDetail {
  run: PaymentRun
  lines: (RunLine & { trade_name: string | null; /** Where its remittance goes */ trade_email: string | null; bills: BillRow[] })[]
}

async function loadRun(db: SupabaseClient, tenantId: string, runId: string): Promise<PaymentRun> {
  const { data } = await db.from('payment_runs').select('*').eq('tenant_id', tenantId).eq('id', runId).maybeSingle()
  if (!data) throw new RunError('That payment run wasn\'t found.', 404)
  return data as PaymentRun
}

async function loadLines(db: SupabaseClient, tenantId: string, runId: string): Promise<RunLine[]> {
  const { data } = await db.from('payment_run_lines').select('*').eq('tenant_id', tenantId).eq('run_id', runId).order('created_at', { ascending: true })
  return (data ?? []) as RunLine[]
}

export async function getRun(db: SupabaseClient, tenantId: string, runId: string): Promise<RunDetail> {
  const run = await loadRun(db, tenantId, runId)
  const lines = await loadLines(db, tenantId, runId)
  const tradeIds = [...new Set(lines.map(l => l.trade_id))]
  const [{ data: trades }, bills] = await Promise.all([
    tradeIds.length ? db.from('trades').select('id, business_name, contact_email, accounts_email').eq('tenant_id', tenantId).in('id', tradeIds) : Promise.resolve({ data: [] }),
    lines.length
      ? db.from('bills').select('*').eq('tenant_id', tenantId).in('id', lines.flatMap(l => l.bill_ids)).then(({ data }) => decorate(db, tenantId, (data ?? []) as Bill[]))
      : Promise.resolve([] as BillRow[]),
  ])
  const tradeById = new Map(((trades ?? []) as { id: string; business_name: string | null; contact_email: string | null; accounts_email: string | null }[]).map(t => [t.id, t]))
  return {
    run,
    lines: lines.map(l => ({
      ...l,
      amount: Number(l.amount),
      trade_name: tradeById.get(l.trade_id)?.business_name ?? null,
      trade_email: remittanceTo(tradeById.get(l.trade_id)) || null,
      bills: bills.filter(b => l.bill_ids.includes(b.id)),
    })),
  }
}

export async function listRuns(db: SupabaseClient, tenantId: string): Promise<(PaymentRun & { line_count: number; remittances_sent: number })[]> {
  const { data } = await db.from('payment_runs').select('*').eq('tenant_id', tenantId).order('run_number', { ascending: false }).limit(100)
  const runs = (data ?? []) as PaymentRun[]
  const ids = runs.map(r => r.id)
  const { data: lines } = ids.length
    ? await db.from('payment_run_lines').select('run_id, remittance_status').eq('tenant_id', tenantId).in('run_id', ids)
    : { data: [] }
  const ls = (lines ?? []) as { run_id: string; remittance_status: string }[]
  return runs.map(r => ({
    ...r,
    total: Number(r.total),
    line_count: ls.filter(l => l.run_id === r.id).length,
    remittances_sent: ls.filter(l => l.run_id === r.id && l.remittance_status === 'sent').length,
  }))
}

/** Take a trade's line (its bills) out of a run not yet paid. An exported run goes back to draft: download the file again. */
export async function removeLine(db: SupabaseClient, p: { tenantId: string; runId: string; lineId: string }): Promise<PaymentRun> {
  const run = await loadRun(db, p.tenantId, p.runId)
  if (run.status !== 'draft' && run.status !== 'exported') throw new RunError(`The run is ${run.status} — nothing can be taken out.`)
  const lines = await loadLines(db, p.tenantId, p.runId)
  const line = lines.find(l => l.id === p.lineId)
  if (!line) throw new RunError('That payment isn\'t in the run.', 404)
  await db.from('bills').update({ payment_run_id: null }).eq('tenant_id', p.tenantId).eq('payment_run_id', run.id).in('id', line.bill_ids)
  await db.from('payment_run_lines').delete().eq('tenant_id', p.tenantId).eq('id', line.id)
  const rest = lines.filter(l => l.id !== line.id)
  if (!rest.length) return cancelRun(db, { tenantId: p.tenantId, runId: run.id, userId: run.created_by ?? '' })
  const total = round2(rest.reduce((s, l) => s + Number(l.amount), 0))
  const { data } = await db.from('payment_runs').update({ total, status: 'draft', updated_at: new Date().toISOString() }).eq('tenant_id', p.tenantId).eq('id', run.id).select('*').single()
  return data as PaymentRun
}

/** Pure: why a line can't go in the file now — its account changed since the run was made. Exported for tests. */
export function lineAccountProblem(line: Pick<RunLine, 'bsb' | 'account_number'>, verified: { bsb: string; account_number: string } | undefined, tradeName: string): string | null {
  if (!verified) return `${tradeName} no longer has a verified bank account. Take them out of the run.`
  if (!sameAccount(verified, line)) {
    return `${tradeName}'s verified bank account changed after this run was made. Take them out and add them to a new run.`
  }
  return null
}

/** The ABA file for the run. Checked again first: settings, every account still the verified one, every bill still approved and not on hold. */
export async function exportRun(db: SupabaseClient, p: { tenantId: string; userId: string; runId: string }): Promise<{ filename: string; content: string; run: PaymentRun }> {
  const run = await loadRun(db, p.tenantId, p.runId)
  if (run.status === 'cancelled') throw new RunError('The run was cancelled.')
  if (run.status === 'paid') throw new RunError('The run has been paid — its file can\'t be made again.')
  const settings = await loadPaymentSettings(db, p.tenantId)
  if (!settings.saved) throw new RunError('Fill in the payment settings first (NAB direct entry details and the account you pay from).')
  const { lines, run: r } = await getRun(db, p.tenantId, p.runId)
  if (!lines.length) throw new RunError('There\'s nothing to pay in this run.')
  const accounts = await verifiedAccounts(db, p.tenantId, lines.map(l => l.trade_id))
  const problems: string[] = []
  for (const l of lines) {
    const name = l.trade_name ?? 'A trade'
    const acct = lineAccountProblem(l, accounts.get(l.trade_id), name)
    if (acct) problems.push(acct)
    const bad = l.bills.filter(b => b.status !== 'approved' || b.on_hold)
    if (bad.length || l.bills.length !== l.bill_ids.length) problems.push(`${name}: an invoice in the run was changed (undone, put on hold or declined). Take them out of the run.`)
  }
  if (problems.length) throw new RunError(problems.join(' '))
  const content = buildAba(settings, lines.map(l => ({ bsb: l.bsb, account_number: l.account_number, account_name: l.account_name, amount: Number(l.amount), reference: l.lodgement_ref })), r.pay_date)
  const { data } = await db.from('payment_runs').update({
    status: 'exported', exported_at: new Date().toISOString(), exported_by: p.userId, export_count: (r.export_count ?? 0) + 1, updated_at: new Date().toISOString(),
  }).eq('tenant_id', p.tenantId).eq('id', run.id).in('status', ['draft', 'exported']).select('*').single()
  return { filename: `IRC-payment-run-${r.run_number}-${r.pay_date}.aba`, content, run: (data as PaymentRun) ?? r }
}

/** The money has gone: the run and its bills are paid. Only after the file was made. */
export async function markRunPaid(db: SupabaseClient, p: { tenantId: string; userId: string; runId: string; paidDate: string }): Promise<PaymentRun> {
  const run = await loadRun(db, p.tenantId, p.runId)
  if (run.status === 'paid') return run
  if (run.status !== 'exported') throw new RunError(run.status === 'draft' ? 'Download the ABA file and pay it in NAB first.' : 'The run was cancelled.')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(p.paidDate)) throw new RunError('Which day was it paid?')
  const lines = await loadLines(db, p.tenantId, p.runId)
  const billIds = lines.flatMap(l => l.bill_ids)
  // Claim the run first, so it's only marked paid once
  const { data: claimed } = await db.from('payment_runs').update({
    status: 'paid', paid_at: p.paidDate, marked_paid_at: new Date().toISOString(), marked_paid_by: p.userId, updated_at: new Date().toISOString(),
  }).eq('tenant_id', p.tenantId).eq('id', run.id).eq('status', 'exported').select('*')
  const updated = ((claimed ?? []) as PaymentRun[])[0]
  if (!updated) return loadRun(db, p.tenantId, p.runId)
  if (billIds.length) {
    await db.from('bills').update({ status: 'paid', paid_at: p.paidDate, updated_at: new Date().toISOString() })
      .eq('tenant_id', p.tenantId).eq('payment_run_id', run.id).in('id', billIds)
  }
  return updated
}

/** Called off: the bills go back to approved and waiting */
export async function cancelRun(db: SupabaseClient, p: { tenantId: string; userId: string; runId: string }): Promise<PaymentRun> {
  const run = await loadRun(db, p.tenantId, p.runId)
  if (run.status === 'cancelled') return run
  if (run.status === 'paid') throw new RunError('The run has been paid — it can\'t be cancelled.')
  const { data } = await db.from('payment_runs').update({
    status: 'cancelled', cancelled_at: new Date().toISOString(), cancelled_by: p.userId || null, updated_at: new Date().toISOString(),
  }).eq('tenant_id', p.tenantId).eq('id', run.id).in('status', ['draft', 'exported']).select('*').single()
  await db.from('bills').update({ payment_run_id: null, updated_at: new Date().toISOString() }).eq('tenant_id', p.tenantId).eq('payment_run_id', run.id).eq('status', 'approved')
  return (data as PaymentRun) ?? run
}
