import type { SupabaseClient } from '@supabase/supabase-js'
import { getGmailClient } from '@/lib/gmail/client'
import { extractMessageParts, getFullMessage } from '@/lib/gmail/messages'
import { logError } from '@/lib/health/errors'
import { bankForBsb, bankProblems, normaliseAccount, normaliseBsb, sameAccount } from './bank'
import { billFiles, readBillFile, BillReadError } from './read'
import { refreshFlags } from './checks'
import type { Bill } from './types'

// Trade bank details (tech spec §28.5). Money only goes to a trade's verified
// account (trade_bank_accounts), and an account only becomes verified when
// the owner approves a proposed one (trade_bank_changes, a permanent record):
//   - a trade with none: the details read off their invoice are proposed, one
//     card to approve;
//   - existing trades: a one-off sweep reads each trade's latest invoice
//     emails and proposes what it finds, flagging trades whose invoices
//     disagree;
//   - a change: blocked until the owner has called the trade on the number on
//     file and says who confirmed it. A changed account on an invoice is a
//     known scam — this has happened to the business before.

export interface BankChange {
  id: string
  tenant_id: string
  trade_id: string
  old_bsb: string | null
  old_account_number: string | null
  old_account_name: string | null
  bsb: string
  account_number: string
  account_name: string | null
  source: 'invoice' | 'email_sweep' | 'manual'
  source_bill_id: string | null
  source_note: string | null
  status: 'pending' | 'approved' | 'rejected' | 'superseded'
  confirmed_with: string | null
  decided_at: string | null
  decided_by: string | null
  decision_note: string | null
  created_at: string
}

export interface BankChangeView extends BankChange {
  trade_name: string | null
  trade_phone: string | null
  bank_name: string | null
  /** A change to an account already verified (needs a phone check), not a first account */
  is_change: boolean
  /** Other pending proposals for the same trade show different details */
  conflicts: boolean
}

export class BankDetailsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BankDetailsError'
  }
}

async function verifiedAccount(db: SupabaseClient, tenantId: string, tradeId: string) {
  const { data } = await db.from('trade_bank_accounts').select('bsb, account_number, account_name').eq('tenant_id', tenantId).eq('trade_id', tradeId).maybeSingle()
  return data as { bsb: string; account_number: string; account_name: string | null } | null
}

/**
 * Proposes details for a trade unless they're its verified account already
 * or the same details are already waiting. Returns the new proposal's id, or null.
 */
export async function proposeBankDetails(db: SupabaseClient, p: {
  tenantId: string
  tradeId: string
  bsb: string | null
  accountNumber: string | null
  accountName?: string | null
  source: BankChange['source']
  sourceBillId?: string | null
  sourceNote?: string | null
}): Promise<string | null> {
  const bsb = normaliseBsb(p.bsb)
  const account = normaliseAccount(p.accountNumber)
  if (!bsb || !account) return null
  const current = await verifiedAccount(db, p.tenantId, p.tradeId)
  if (current && sameAccount(current, { bsb, account_number: account })) return null
  const { data: waiting } = await db.from('trade_bank_changes').select('bsb, account_number').eq('tenant_id', p.tenantId).eq('trade_id', p.tradeId).eq('status', 'pending')
  if ((waiting ?? []).some(w => sameAccount(w as { bsb: string; account_number: string }, { bsb, account_number: account }))) return null
  const { data, error } = await db.from('trade_bank_changes').insert({
    tenant_id: p.tenantId,
    trade_id: p.tradeId,
    old_bsb: current?.bsb ?? null,
    old_account_number: current?.account_number ?? null,
    old_account_name: current?.account_name ?? null,
    bsb,
    account_number: account,
    account_name: p.accountName?.trim() || null,
    source: p.source,
    source_bill_id: p.sourceBillId ?? null,
    source_note: p.sourceNote ?? null,
    status: 'pending',
  }).select('id').single()
  if (error) {
    await logError('bills-bank', error, { tenantId: p.tenantId, detail: { trade_id: p.tradeId, step: 'propose' } })
    return null
  }
  return (data as { id: string }).id
}

/** Proposes the details printed on a bill, for its trade */
export async function proposeFromBill(db: SupabaseClient, bill: Pick<Bill, 'id' | 'tenant_id' | 'trade_id' | 'bank_bsb' | 'bank_account_number' | 'bank_account_name' | 'invoice_number' | 'received_at'>): Promise<string | null> {
  if (!bill.trade_id) return null
  return proposeBankDetails(db, {
    tenantId: bill.tenant_id,
    tradeId: bill.trade_id,
    bsb: bill.bank_bsb,
    accountNumber: bill.bank_account_number,
    accountName: bill.bank_account_name,
    source: 'invoice',
    sourceBillId: bill.id,
    sourceNote: `From invoice ${bill.invoice_number ?? '(no number)'}, received ${new Date(bill.received_at).toLocaleDateString('en-AU', { timeZone: 'Australia/Perth' })}`,
  })
}

/** Proposals, newest first, with what the screen needs to judge them */
export async function listBankChanges(db: SupabaseClient, tenantId: string, status: BankChange['status'] | 'all' = 'pending'): Promise<BankChangeView[]> {
  let q = db.from('trade_bank_changes').select('*').eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(300)
  if (status !== 'all') q = q.eq('status', status)
  const { data } = await q
  const rows = (data ?? []) as BankChange[]
  const tradeIds = [...new Set(rows.map(r => r.trade_id))]
  const { data: trades } = tradeIds.length
    ? await db.from('trades').select('id, business_name, contact_mobile, contact_office').eq('tenant_id', tenantId).in('id', tradeIds)
    : { data: [] }
  const byId = new Map((trades ?? []).map(t => [t.id as string, t as { business_name: string | null; contact_mobile: string | null; contact_office: string | null }]))
  const { data: pendingAll } = tradeIds.length
    ? await db.from('trade_bank_changes').select('id, trade_id, bsb, account_number').eq('tenant_id', tenantId).eq('status', 'pending').in('trade_id', tradeIds)
    : { data: [] }
  return rows.map(r => {
    const t = byId.get(r.trade_id)
    const others = (pendingAll ?? []).filter(o => o.trade_id === r.trade_id && o.id !== r.id)
    return {
      ...r,
      trade_name: t?.business_name ?? null,
      trade_phone: t?.contact_mobile || t?.contact_office || null,
      bank_name: bankForBsb(r.bsb),
      is_change: !!r.old_account_number,
      conflicts: r.status === 'pending' && others.some(o => !sameAccount(o as { bsb: string; account_number: string }, r)),
    }
  })
}

async function recheckTradeBills(db: SupabaseClient, tenantId: string, tradeId: string): Promise<void> {
  const { data } = await db.from('bills').select('*').eq('tenant_id', tenantId).eq('trade_id', tradeId).in('status', ['needs_matching', 'received', 'approved']).limit(100)
  for (const b of (data ?? []) as Bill[]) await refreshFlags(db, b)
}

/**
 * Approves a proposed account: it becomes the trade's verified account. A
 * change to an account already verified needs the name of who at the trade
 * confirmed it by phone.
 */
export async function approveBankChange(db: SupabaseClient, p: { tenantId: string; userId: string; changeId: string; confirmedWith?: string | null; note?: string | null }): Promise<BankChange> {
  const { data } = await db.from('trade_bank_changes').select('*').eq('tenant_id', p.tenantId).eq('id', p.changeId).maybeSingle()
  const change = data as BankChange | null
  if (!change) throw new BankDetailsError('That bank detail proposal wasn\'t found.')
  if (change.status !== 'pending') throw new BankDetailsError(`It has already been ${change.status}.`)
  const current = await verifiedAccount(db, p.tenantId, change.trade_id)
  const isChange = !!current && !sameAccount(current, change)
  if (isChange && !p.confirmedWith?.trim()) {
    throw new BankDetailsError('This changes an account that was already verified. Call the trade on the number on file (not one from the invoice or email), then say who confirmed it.')
  }
  const now = new Date().toISOString()
  const { error: accErr } = await db.from('trade_bank_accounts').upsert({
    trade_id: change.trade_id,
    tenant_id: p.tenantId,
    bsb: change.bsb,
    account_number: change.account_number,
    account_name: change.account_name,
    verified_at: now,
    verified_by: p.userId,
    change_id: change.id,
    updated_at: now,
  }, { onConflict: 'trade_id' })
  if (accErr) throw new BankDetailsError(`The account couldn't be saved: ${accErr.message}`)
  const { data: updated } = await db.from('trade_bank_changes').update({
    status: 'approved', decided_at: now, decided_by: p.userId, confirmed_with: p.confirmedWith?.trim() || null, decision_note: p.note?.trim() || null,
    // What it replaced, as it was when approved
    old_bsb: current?.bsb ?? null, old_account_number: current?.account_number ?? null, old_account_name: current?.account_name ?? null,
  }).eq('tenant_id', p.tenantId).eq('id', change.id).select('*').single()
  // Other proposals for the trade are settled by this one
  await db.from('trade_bank_changes').update({ status: 'superseded', decided_at: now, decided_by: p.userId, decision_note: 'Another account was approved' })
    .eq('tenant_id', p.tenantId).eq('trade_id', change.trade_id).eq('status', 'pending')
  await recheckTradeBills(db, p.tenantId, change.trade_id)
  return updated as BankChange
}

export async function rejectBankChange(db: SupabaseClient, p: { tenantId: string; userId: string; changeId: string; note?: string | null }): Promise<BankChange> {
  const { data } = await db.from('trade_bank_changes').update({ status: 'rejected', decided_at: new Date().toISOString(), decided_by: p.userId, decision_note: p.note?.trim() || null })
    .eq('tenant_id', p.tenantId).eq('id', p.changeId).eq('status', 'pending').select('*').maybeSingle()
  if (!data) throw new BankDetailsError('That proposal wasn\'t found, or was already decided.')
  return data as BankChange
}

/** The owner types a trade's account in (from their own records): proposed and approved in one go, and logged */
export async function enterBankDetails(db: SupabaseClient, p: { tenantId: string; userId: string; tradeId: string; bsb: string; accountNumber: string; accountName?: string | null; confirmedWith?: string | null }): Promise<BankChange> {
  const problems = bankProblems(p.bsb, p.accountNumber)
  if (problems.length) throw new BankDetailsError(problems.join(' '))
  const current = await verifiedAccount(db, p.tenantId, p.tradeId)
  if (current && sameAccount(current, { bsb: normaliseBsb(p.bsb)!, account_number: normaliseAccount(p.accountNumber)! })) {
    throw new BankDetailsError('That\'s already the trade\'s verified account.')
  }
  if (current && !p.confirmedWith?.trim()) {
    throw new BankDetailsError('This trade already has a verified account. Call them on the number on file to confirm the new one, then say who confirmed it.')
  }
  const { data, error } = await db.from('trade_bank_changes').insert({
    tenant_id: p.tenantId, trade_id: p.tradeId,
    old_bsb: current?.bsb ?? null, old_account_number: current?.account_number ?? null, old_account_name: current?.account_name ?? null,
    bsb: normaliseBsb(p.bsb), account_number: normaliseAccount(p.accountNumber), account_name: p.accountName?.trim() || null,
    source: 'manual', source_note: 'Entered by hand', status: 'pending',
  }).select('id').single()
  if (error || !data) throw new BankDetailsError(`It couldn't be saved: ${error?.message ?? 'unknown error'}`)
  return approveBankChange(db, { tenantId: p.tenantId, userId: p.userId, changeId: (data as { id: string }).id, confirmedWith: p.confirmedWith })
}

/** Verified accounts by trade, for the screen (owner only) */
export async function verifiedAccounts(db: SupabaseClient, tenantId: string): Promise<{ trade_id: string; bsb: string; account_number: string; account_name: string | null; verified_at: string }[]> {
  const { data } = await db.from('trade_bank_accounts').select('trade_id, bsb, account_number, account_name, verified_at').eq('tenant_id', tenantId)
  return (data ?? []) as { trade_id: string; bsb: string; account_number: string; account_name: string | null; verified_at: string }[]
}

// ── The one-off sweep ───────────────────────────────────────────────────────

export interface SweepResult {
  /** Trades looked at in this run */
  looked: number
  /** Proposals made */
  proposed: number
  /** Trades whose invoices showed two different accounts */
  conflicting: string[]
  /** Trades still to look at (run again to carry on) */
  remaining: number
}

const SWEEP_INVOICES_PER_TRADE = 2

/**
 * Reads each active trade's latest invoice emails in Gmail and proposes the
 * bank details printed on them, for trades with no verified account and
 * nothing waiting. Stops after budgetMs; run again to carry on. Each trade is
 * looked at once (trades.bank_sweep_checked_at).
 */
export async function sweepBankDetails(db: SupabaseClient, tenantId: string, opts: { budgetMs?: number; maxTrades?: number } = {}): Promise<SweepResult> {
  const started = Date.now()
  const budget = opts.budgetMs ?? 45_000
  const { data: trades } = await db.from('trades').select('id, business_name, contact_email').eq('tenant_id', tenantId).eq('status', 'active')
    .not('contact_email', 'is', null).is('bank_sweep_checked_at', null)
  const [{ data: accounts }, { data: changes }] = await Promise.all([
    db.from('trade_bank_accounts').select('trade_id').eq('tenant_id', tenantId),
    db.from('trade_bank_changes').select('trade_id').eq('tenant_id', tenantId).in('status', ['pending', 'approved']),
  ])
  const done = new Set<string>([
    ...(accounts ?? []).map(a => a.trade_id as string),
    ...(changes ?? []).map(c => c.trade_id as string),
  ])
  const todo = (trades ?? []).filter(t => !done.has(t.id as string) && /@/.test(String(t.contact_email)))
  const result: SweepResult = { looked: 0, proposed: 0, conflicting: [], remaining: todo.length }
  const gmail = getGmailClient()

  for (const trade of todo.slice(0, opts.maxTrades ?? 50)) {
    if (Date.now() - started > budget) break
    const emails = String(trade.contact_email).split(/[,;\s]+/).filter(e => e.includes('@'))
    const found: { bsb: string; account_number: string; account_name: string | null; note: string }[] = []
    try {
      const list = await gmail.users.messages.list({
        userId: 'me',
        q: `from:(${emails.join(' OR ')}) has:attachment (invoice OR "tax invoice" OR deposit) newer_than:2y`,
        maxResults: 6,
      })
      for (const m of list.data.messages ?? []) {
        if (found.length >= SWEEP_INVOICES_PER_TRADE || Date.now() - started > budget) break
        const msg = await extractMessageParts(await getFullMessage(m.id!))
        for (const att of billFiles(msg.attachments).slice(0, 2)) {
          if (!att.data) continue
          try {
            const reading = await readBillFile(db, tenantId, { filename: att.filename, mimeType: att.mimeType, data: Buffer.from(att.data, 'base64') },
              { subject: msg.subject, fromEmail: msg.fromEmail, fromName: msg.fromName, bodyText: msg.bodyText }, { feature: 'bill-bank-sweep' })
            if (reading.is_invoice && reading.bsb && reading.account_number) {
              found.push({ bsb: reading.bsb, account_number: reading.account_number, account_name: reading.account_name,
                note: `From invoice ${reading.invoice_number ?? '(no number)'}${reading.invoice_date ? ` dated ${reading.invoice_date}` : ''}, found in past emails` })
              break
            }
          } catch (err) {
            if (!(err instanceof BillReadError)) throw err
          }
        }
      }
    } catch (err) {
      await logError('bills-bank-sweep', err, { tenantId, detail: { trade_id: trade.id } })
      continue
    }
    result.looked++
    result.remaining--
    if (found.length > 1 && !sameAccount(found[0], found[1])) result.conflicting.push(String(trade.business_name ?? trade.id))
    for (const f of found) {
      const id = await proposeBankDetails(db, { tenantId, tradeId: trade.id as string, bsb: f.bsb, accountNumber: f.account_number, accountName: f.account_name, source: 'email_sweep', sourceNote: f.note })
      if (id) result.proposed++
    }
    // Marks the trade as looked at, found or not
    await db.from('trades').update({ bank_sweep_checked_at: new Date().toISOString() }).eq('tenant_id', tenantId).eq('id', trade.id)
  }
  return result
}
