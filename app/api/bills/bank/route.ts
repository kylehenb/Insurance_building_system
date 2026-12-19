import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { approveBankChange, BankDetailsError, enterBankDetails, listBankChanges, rejectBankChange, sweepBankDetails, verifiedAccounts } from '@/lib/bills/bank-changes'
import { bankForBsb, formatBsb } from '@/lib/bills/bank'
import type { OperationPayload } from '@/lib/approvals/operations'

// Trade bank details (tech spec §28.5), owner only: GET the proposals waiting
// for approval, recent decisions and the trades' verified accounts; POST
// { action: 'approve' | 'reject' | 'enter' | 'sweep', … }.

export const maxDuration = 300

export async function GET() {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.bank_details')
  if (denied) return denied
  const db = mailDb()
  const [pending, decided, accounts, { data: trades }] = await Promise.all([
    listBankChanges(db, me.tenantId, 'pending'),
    listBankChanges(db, me.tenantId, 'all'),
    verifiedAccounts(db, me.tenantId),
    db.from('trades').select('id, business_name, primary_trade, contact_email, contact_mobile, contact_office, status, bank_sweep_checked_at').eq('tenant_id', me.tenantId).order('business_name'),
  ])
  const accountByTrade = new Map(accounts.map(a => [a.trade_id, a]))
  const tradeRows = (trades ?? []).map(t => {
    const a = accountByTrade.get(t.id as string)
    return {
      id: t.id, business_name: t.business_name, primary_trade: t.primary_trade, status: t.status, phone: t.contact_mobile || t.contact_office || null,
      swept: !!t.bank_sweep_checked_at,
      account: a ? { bsb: formatBsb(a.bsb), account_number: a.account_number, account_name: a.account_name, bank: bankForBsb(a.bsb), verified_at: a.verified_at } : null,
    }
  })
  const activeWithEmail = (trades ?? []).filter(t => t.status === 'active' && t.contact_email)
  return NextResponse.json({
    pending,
    decided: decided.filter(d => d.status !== 'pending').slice(0, 50),
    trades: tradeRows,
    sweep: {
      remaining: activeWithEmail.filter(t => !t.bank_sweep_checked_at && !accountByTrade.has(t.id as string) && !pending.some(p => p.trade_id === t.id)).length,
      done: activeWithEmail.filter(t => t.bank_sweep_checked_at).length,
    },
  })
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null)

export async function POST(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.bank_details')
  if (denied) return denied
  let body: Record<string, unknown>
  try {
    body = await req.json() as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }
  const db = mailDb()
  try {
    let payload: OperationPayload<'bank.decide'>
    if (body.action === 'approve') {
      const changeId = str(body.changeId)
      if (!changeId) return NextResponse.json({ error: 'changeId is required' }, { status: 400 })
      payload = { decision: 'approve', changeId, confirmedWith: str(body.confirmedWith), note: str(body.note) }
      await approveBankChange(db, { tenantId: me.tenantId, userId: me.userId, changeId, confirmedWith: str(body.confirmedWith), note: str(body.note) })
    } else if (body.action === 'reject') {
      const changeId = str(body.changeId)
      if (!changeId) return NextResponse.json({ error: 'changeId is required' }, { status: 400 })
      payload = { decision: 'reject', changeId, note: str(body.note) }
      await rejectBankChange(db, { tenantId: me.tenantId, userId: me.userId, changeId, note: str(body.note) })
    } else if (body.action === 'enter') {
      const tradeId = str(body.tradeId)
      if (!tradeId) return NextResponse.json({ error: 'Pick the trade.' }, { status: 400 })
      const { data: trade } = await db.from('trades').select('id').eq('tenant_id', me.tenantId).eq('id', tradeId).maybeSingle()
      if (!trade) return NextResponse.json({ error: 'That trade wasn\'t found.' }, { status: 404 })
      payload = { decision: 'enter', tradeId, bsb: str(body.bsb) ?? '', accountNumber: str(body.accountNumber) ?? '', accountName: str(body.accountName), confirmedWith: str(body.confirmedWith) }
      await enterBankDetails(db, { tenantId: me.tenantId, userId: me.userId, tradeId, bsb: payload.bsb, accountNumber: payload.accountNumber, accountName: payload.accountName, confirmedWith: payload.confirmedWith })
    } else if (body.action === 'sweep') {
      // Reads trades' past invoice emails for their bank details; run again to carry on
      const result = await sweepBankDetails(db, me.tenantId, { budgetMs: 240_000 })
      return NextResponse.json({ sweep: result })
    } else {
      return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
    }
    await recordOperation({ tenantId: me.tenantId, userId: me.userId, action: 'bills.bank_details', operation: 'bank.decide', payload })
    return NextResponse.json({ ok: true })
  } catch (err) {
    if (err instanceof BankDetailsError) return NextResponse.json({ error: err.message }, { status: 400 })
    throw err
  }
}
