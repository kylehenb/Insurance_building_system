import type { SupabaseClient } from '@supabase/supabase-js'
import { clearsBar, BAR } from '@/lib/learning/autonomy'
import { recordLearning } from '@/lib/learning/events'
import { recordSystemEvent } from '@/lib/activity/log'
import { logError } from '@/lib/health/errors'
import { refreshFlags, refreshRelated } from './checks'
import { BILL_DECISION_FEATURE, billSituation, readChanges } from './decide'
import { payableAmount, type Bill, type BillFlag } from './types'

// Auto-approve per trade (tech spec §28.10, plan §8). A trade's invoices can
// approve themselves once the owner switches that trade on. It's off until
// then; the owner is asked once the trade's track record clears the bar for
// money (lib/learning/autonomy.ts 'high': 39 of their last 40 invoices
// approved by the owner exactly as read and matched). Only an invoice with
// nothing to look at closely goes through by itself: on a job and work
// order, read cleanly, not on hold, an amount, and no check failing at all —
// so never over the allocation, never a possible duplicate, never with bank
// details changed or unverified, never with the works not complete. Each one
// is in Done for you with an undo; an undo puts it back for approval and
// turns the trade's switch straight off.

export const AUTO_APPROVE_RISK = 'high' as const

export interface TrackRecord {
  /** The owner's recent decisions on this trade's invoices that auto-approve could have made */
  decided: number
  /** Of them, approved exactly as read and matched */
  accepted: number
  needed: number
  ready: boolean
}

export interface TradeAutoApprove {
  trade_id: string
  trade_name: string
  enabled: boolean
  changed_at: string | null
  suggested: boolean
  off_reason: string | null
  record: TrackRecord
  /** Approved by itself in the last 30 days */
  auto_count: number
}

type SwitchRow = { tenant_id: string; trade_id: string; enabled: boolean; changed_by: string | null; changed_at: string | null; suggested_at: string | null; dismissed_at: string | null; off_reason: string | null }

/** Pure: why this bill can't approve itself (null: it can). Exported for tests. */
export function autoApproveProblem(b: Pick<Bill, 'status' | 'job_id' | 'work_order_id' | 'trade_id' | 'read_status' | 'on_hold' | 'amount_to_pay' | 'amount_inc_gst' | 'payment_run_id'>, flags: BillFlag[]): string | null {
  if (b.status !== 'received') return 'Not waiting for approval.'
  if (!b.job_id || !b.work_order_id || !b.trade_id) return 'Not matched to a trade\'s work order.'
  if (b.read_status !== 'read') return 'Not read cleanly.'
  if (b.on_hold) return 'On hold.'
  if (b.payment_run_id) return 'In a payment run.'
  if (!(payableAmount(b) > 0)) return 'No amount.'
  const failing = flags.filter(f => f.severity !== 'info')
  if (failing.length) return `A check failed: ${failing.map(f => f.message).join(' ')}`
  return null
}

/**
 * Pure: how the owner's own decisions on a trade's invoices went, newest
 * first — only the ones auto-approve would ever have made (not over
 * allocation). Right = approved with nothing edited and the match kept;
 * a decline, an edit or a match changed by hand counts against it.
 */
export function trackRecord(bills: Pick<Bill, 'status' | 'decided_at' | 'decided_by' | 'over_allocation_reason' | 'match_source' | 'ai_reading' | 'kind' | 'supplier_name' | 'invoice_number' | 'invoice_date' | 'stated_due_date' | 'abn' | 'amount_ex_gst' | 'gst' | 'amount_inc_gst' | 'bank_bsb' | 'bank_account_number' | 'bank_account_name' | 'description' | 'auto_approved'>[]): TrackRecord {
  const needed = BAR[AUTO_APPROVE_RISK].last
  const decided = bills
    .filter(b => b.decided_by && !b.auto_approved && b.decided_at && ['approved', 'paid', 'rejected'].includes(b.status) && !b.over_allocation_reason)
    .sort((a, b) => (b.decided_at! < a.decided_at! ? -1 : 1))
    .slice(0, needed)
  const accepted = decided.filter(b => b.status !== 'rejected' && b.match_source !== 'manual' && !readChanges(b).length).length
  return { decided: decided.length, accepted, needed, ready: clearsBar(AUTO_APPROVE_RISK, accepted, decided.length) }
}

async function switches(db: SupabaseClient, tenantId: string): Promise<SwitchRow[]> {
  const { data } = await db.from('trade_auto_approve').select('*').eq('tenant_id', tenantId)
  return (data ?? []) as SwitchRow[]
}

/** Every trade that has sent invoices: its switch, its track record, and whether the owner is being asked to switch it on */
export async function listTradeAutoApprove(db: SupabaseClient, tenantId: string): Promise<TradeAutoApprove[]> {
  const { data } = await db.from('bills').select('*').eq('tenant_id', tenantId).not('trade_id', 'is', null).order('created_at', { ascending: false }).limit(2000)
  const bills = (data ?? []) as Bill[]
  const tradeIds = [...new Set(bills.map(b => b.trade_id!))]
  if (!tradeIds.length) return []
  const [{ data: trades }, rows] = await Promise.all([
    db.from('trades').select('id, business_name').eq('tenant_id', tenantId).in('id', tradeIds),
    switches(db, tenantId),
  ])
  const names = new Map(((trades ?? []) as { id: string; business_name: string }[]).map(t => [t.id, t.business_name]))
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const out: TradeAutoApprove[] = []
  for (const tradeId of tradeIds) {
    const mine = bills.filter(b => b.trade_id === tradeId)
    const record = trackRecord(mine)
    let row = rows.find(r => r.trade_id === tradeId)
    // Ready and not on: ask (once; "Not now" asks again 30 days later)
    if (record.ready && !row?.enabled && (!row?.suggested_at || (row.dismissed_at && row.dismissed_at >= row.suggested_at && row.dismissed_at < new Date(Date.now() - 30 * 86_400_000).toISOString()))) {
      const suggested_at = new Date().toISOString()
      await db.from('trade_auto_approve').upsert({ tenant_id: tenantId, trade_id: tradeId, enabled: false, suggested_at, dismissed_at: row?.dismissed_at ?? null, off_reason: row?.off_reason ?? null }, { onConflict: 'tenant_id,trade_id' })
      row = { ...(row ?? { tenant_id: tenantId, trade_id: tradeId, enabled: false, changed_by: null, changed_at: null, dismissed_at: null, off_reason: null }), suggested_at }
    }
    out.push({
      trade_id: tradeId,
      trade_name: names.get(tradeId) ?? 'A trade',
      enabled: !!row?.enabled,
      changed_at: row?.changed_at ?? null,
      suggested: !!row && !row.enabled && !!row.suggested_at && (!row.dismissed_at || row.dismissed_at < row.suggested_at),
      off_reason: row?.off_reason ?? null,
      record,
      auto_count: mine.filter(b => b.auto_approved && (b.decided_at ?? '') >= since).length,
    })
  }
  return out.sort((a, b) => Number(b.enabled) - Number(a.enabled) || Number(b.suggested) - Number(a.suggested) || b.record.decided - a.record.decided || a.trade_name.localeCompare(b.trade_name))
}

export async function setTradeAutoApprove(db: SupabaseClient, p: { tenantId: string; userId: string; tradeId: string; enabled: boolean }): Promise<void> {
  const { data: trade } = await db.from('trades').select('id').eq('tenant_id', p.tenantId).eq('id', p.tradeId).maybeSingle()
  if (!trade) throw new Error('That trade wasn\'t found.')
  const existing = (await switches(db, p.tenantId)).find(r => r.trade_id === p.tradeId)
  await db.from('trade_auto_approve').upsert({
    tenant_id: p.tenantId, trade_id: p.tradeId, enabled: p.enabled, changed_by: p.userId, changed_at: new Date().toISOString(),
    suggested_at: existing?.suggested_at ?? null, dismissed_at: existing?.dismissed_at ?? null, off_reason: p.enabled ? null : existing?.off_reason ?? null,
  }, { onConflict: 'tenant_id,trade_id' })
}

/** "Not now" on the suggestion */
export async function dismissAutoApproveSuggestion(db: SupabaseClient, p: { tenantId: string; tradeId: string }): Promise<void> {
  await db.from('trade_auto_approve').update({ dismissed_at: new Date().toISOString() }).eq('tenant_id', p.tenantId).eq('trade_id', p.tradeId)
}

const money = (n: number) => `$${n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/**
 * After a new invoice is saved: approve it by itself if its trade is switched
 * on and nothing about it needs a look. Returns whether it did. Never throws.
 */
export async function tryAutoApprove(db: SupabaseClient, bill: Bill): Promise<boolean> {
  try {
    if (!bill.trade_id || bill.status !== 'received') return false
    const row = (await switches(db, bill.tenant_id)).find(r => r.trade_id === bill.trade_id)
    if (!row?.enabled) return false
    // Checked fresh, never on what was saved a moment ago
    const flags = await refreshFlags(db, bill)
    if (autoApproveProblem(bill, flags)) return false

    const at = new Date().toISOString()
    const { data: claimed } = await db.from('bills').update({ status: 'approved', auto_approved: true, decided_at: at, decided_by: null, updated_at: at })
      .eq('tenant_id', bill.tenant_id).eq('id', bill.id).eq('status', 'received').select('*')
    const saved = ((claimed ?? []) as Bill[])[0]
    if (!saved) return false
    await refreshRelated(db, saved)

    const { data: trade } = await db.from('trades').select('business_name').eq('id', bill.trade_id).maybeSingle()
    const name = (trade as { business_name: string } | null)?.business_name ?? bill.supplier_name ?? 'a trade'
    const summary = `Approved ${name}'s ${bill.kind === 'deposit' ? 'deposit ' : ''}invoice ${bill.invoice_number ?? ''} for ${money(payableAmount(saved))}: within the work order allocation, every check passed`.replace(/\s+/g, ' ')
    const { data: action } = await db.from('auto_actions').insert({
      tenant_id: bill.tenant_id, job_id: bill.job_id, kind: 'bill_approved', summary, source: 'bill', source_ref: bill.id,
      target: { bill_id: bill.id, work_order_id: bill.work_order_id }, before: { status: 'received' }, after: { status: 'approved' }, status: 'done',
    }).select('id').single()
    if (bill.job_id) {
      await recordSystemEvent({ tenantId: bill.tenant_id, jobId: bill.job_id, event: 'bill.auto_approved', summary, facts: { bill_id: bill.id, auto_action_id: (action as { id: string } | null)?.id ?? null }, service: db as never })
    }
    const situation = await billSituation(db, { ...saved, flags })
    await recordLearning(db, {
      tenantId: bill.tenant_id, feature: BILL_DECISION_FEATURE, sourceTable: 'bills', sourceId: bill.id, situation, situationText: summary,
      proposed: { flags: flags.map(f => f.code) }, final: { decision: 'approved', auto: true }, outcome: 'auto', kind: bill.kind,
    })
    return true
  } catch (err) {
    await logError('bills-auto-approve', err, { tenantId: bill.tenant_id, detail: { bill_id: bill.id } })
    return false
  }
}

/**
 * An invoice that approved itself was put back (undone, from the bill or
 * Done for you): the Done for you entry is marked undone, the trade's switch
 * goes off saying why, and the learning module counts it against the trade.
 * The bill itself is reopened by reopenBill. Never throws.
 */
export async function autoApprovalUndone(db: SupabaseClient, bill: Bill, userId: string | null, reason?: string | null): Promise<void> {
  try {
    const at = new Date().toISOString()
    await db.from('auto_actions').update({ status: 'undone', undone_at: at, undone_by: userId || null })
      .eq('tenant_id', bill.tenant_id).eq('source', 'bill').eq('source_ref', bill.id).eq('status', 'done')
    if (bill.trade_id) {
      const why = `Undone on invoice ${bill.invoice_number ?? ''}${reason?.trim() ? `: ${reason.trim()}` : ''}`.replace(/\s+/g, ' ').slice(0, 300)
      await db.from('trade_auto_approve').update({ enabled: false, changed_at: at, changed_by: userId || null, suggested_at: null, off_reason: why })
        .eq('tenant_id', bill.tenant_id).eq('trade_id', bill.trade_id)
    }
    const situation = await billSituation(db, bill)
    await recordLearning(db, {
      tenantId: bill.tenant_id, feature: BILL_DECISION_FEATURE, sourceTable: 'bills', sourceId: bill.id, situation,
      situationText: `Invoice ${bill.invoice_number ?? ''} approved by itself, undone by the office`,
      proposed: { decision: 'approved', auto: true }, final: { decision: 'reopened' }, changes: ['Auto-approval undone'],
      outcome: reason?.trim() ? 'instructed' : 'skipped', instruction: reason?.trim() || undefined, kind: bill.kind, userId: userId ?? undefined,
    })
  } catch (err) {
    await logError('bills-auto-approve', err, { tenantId: bill.tenant_id, detail: { bill_id: bill.id, step: 'undo' } })
  }
}
