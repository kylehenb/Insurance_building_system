import type { SupabaseClient } from '@supabase/supabase-js'
import { recordLearning, type Situation } from '@/lib/learning/events'
import { autoApprovalUndone } from './auto-approve'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { normaliseAccount, normaliseBsb } from './bank'
import { payBy } from './dates'
import { refreshFlags, refreshRelated } from './checks'
import { proposeFromBill } from './bank-changes'
import { raiseVariationClaim } from './variation'
import { BILL_READ_FEATURE } from './read'
import { ACKNOWLEDGE_FLAGS, BILL_KINDS, OVER_ALLOCATION_REASONS, type Bill, type BillKind, type OverAllocationReason } from './types'

// What the owner does with a bill (tech spec §28.3): match it to a job, edit
// what was read, approve, decline, hold, or undo a decision. Each is one
// shared function — the Bills to pay screen's API routes and approvals call
// these. Every decision is recorded with the learning module next to what
// the AI read and matched, so reading and matching improve (features
// 'bill-read', 'bill-match', 'bill-decision').

export const BILL_DECISION_FEATURE = 'bill-decision'
export const BILL_MATCH_FEATURE = 'bill-match'
export { BILL_READ_FEATURE }

export { ACKNOWLEDGE_FLAGS }

export class BillError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
    this.name = 'BillError'
  }
}

export async function loadBill(db: SupabaseClient, tenantId: string, billId: string): Promise<Bill> {
  const { data } = await db.from('bills').select('*').eq('tenant_id', tenantId).eq('id', billId).maybeSingle()
  if (!data) throw new BillError('That invoice wasn\'t found.', 404)
  return data as Bill
}

async function save(db: SupabaseClient, bill: Bill, changes: Partial<Bill>): Promise<Bill> {
  const { data, error } = await db.from('bills').update({ ...changes, updated_at: new Date().toISOString() })
    .eq('tenant_id', bill.tenant_id).eq('id', bill.id).select('*').single()
  if (error || !data) throw new BillError(`The invoice couldn't be saved: ${error?.message ?? 'unknown error'}`, 500)
  return data as Bill
}

/** The facts that make two invoices alike, for the learning module */
export async function billSituation(db: SupabaseClient, bill: Bill): Promise<Situation> {
  const { data: trade } = bill.trade_id ? await db.from('trades').select('business_name').eq('id', bill.trade_id).maybeSingle() : { data: null }
  return {
    trade: (trade as { business_name: string | null } | null)?.business_name ?? null,
    sender_domain: bill.from_email?.split('@')[1]?.toLowerCase() ?? null,
    kind: bill.kind,
    over_allocation: bill.flags.some(f => f.code === 'over_allocation') ? 'yes' : 'no',
  }
}

const describe = (b: Bill, situation: Situation) =>
  `${b.kind} invoice ${b.invoice_number ?? ''} from ${situation.trade ?? b.supplier_name ?? 'unknown'} for ${b.amount_inc_gst ?? '?'}`.replace(/\s+/g, ' ')

const READ_FIELDS = ['kind', 'supplier_name', 'invoice_number', 'invoice_date', 'stated_due_date', 'abn', 'amount_ex_gst', 'gst', 'amount_inc_gst', 'bank_bsb', 'bank_account_number', 'bank_account_name', 'description'] as const
type ReadField = typeof READ_FIELDS[number]

/** What the AI read for a field, from the reading kept on the bill */
function readValue(reading: Record<string, unknown> | null, field: ReadField): unknown {
  if (!reading) return undefined
  const map: Partial<Record<ReadField, string>> = { stated_due_date: 'due_date', bank_bsb: 'bsb', bank_account_number: 'account_number', bank_account_name: 'account_name' }
  return reading[map[field] ?? field]
}

/** Fields whose value now differs from what the AI read: "Amount inc GST: 1100 → 1210" */
export function readChanges(bill: Pick<Bill, ReadField | 'ai_reading'>): string[] {
  const reading = bill.ai_reading as Record<string, unknown> | null
  if (!reading) return []
  const norm = (v: unknown) => (v == null || v === '' ? null : typeof v === 'number' ? Math.round(v * 100) / 100 : String(v).trim())
  return READ_FIELDS.flatMap(f => {
    const was = norm(readValue(reading, f))
    const now = norm(bill[f] as unknown)
    const label = f.replace(/_/g, ' ')
    return was !== now && !(typeof was === 'number' && Number(now) === was) ? [`${label}: ${was ?? '—'} → ${now ?? '—'}`] : []
  })
}

// ── Editing what was read ───────────────────────────────────────────────────

export type BillEdit = Partial<Pick<Bill, ReadField | 'amount_to_pay'>>

const NUMBER_FIELDS = new Set(['amount_ex_gst', 'gst', 'amount_inc_gst', 'amount_to_pay'])
const DATE_FIELDS = new Set(['invoice_date', 'stated_due_date'])

export function cleanEdit(edit: Record<string, unknown>): BillEdit {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(edit)) {
    if (!(READ_FIELDS as readonly string[]).includes(key) && key !== 'amount_to_pay') continue
    if (value === null || value === '') { out[key] = null; continue }
    if (NUMBER_FIELDS.has(key)) {
      const n = Number(String(value).replace(/[$,\s]/g, ''))
      if (!Number.isFinite(n) || n < 0) throw new BillError(`${key.replace(/_/g, ' ')} must be an amount.`)
      out[key] = Math.round(n * 100) / 100
    } else if (DATE_FIELDS.has(key)) {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new BillError(`${key.replace(/_/g, ' ')} must be a date.`)
      out[key] = value
    } else if (key === 'kind') {
      if (!BILL_KINDS.includes(value as BillKind)) throw new BillError('Pick deposit, progress claim, final or supplier.')
      out[key] = value
    } else if (key === 'bank_bsb') {
      const bsb = normaliseBsb(String(value))
      if (!bsb) throw new BillError('The BSB must be 6 digits.')
      out[key] = bsb
    } else if (key === 'bank_account_number') {
      const acc = normaliseAccount(String(value))
      if (!acc) throw new BillError('The account number must be 5 to 9 digits.')
      out[key] = acc
    } else {
      out[key] = String(value).trim().slice(0, 2000)
    }
  }
  return out as BillEdit
}

export async function editBill(db: SupabaseClient, p: { tenantId: string; userId: string; billId: string; edit: Record<string, unknown> }): Promise<Bill> {
  const bill = await loadBill(db, p.tenantId, p.billId)
  if (bill.status === 'paid') throw new BillError('A paid invoice can\'t be changed.')
  notInRun(bill)
  const edit = cleanEdit(p.edit)
  if (!Object.keys(edit).length) return bill
  const changes: Partial<Bill> = { ...edit }
  if (edit.kind && edit.kind !== bill.kind) changes.pay_by = payBy(bill.received_at, edit.kind)
  if (bill.read_status === 'failed') changes.read_status = 'manual'
  let saved = await save(db, bill, changes)
  saved = { ...saved, flags: await refreshFlags(db, saved) }
  await refreshRelated(db, saved)
  if ((edit.bank_bsb !== undefined || edit.bank_account_number !== undefined) && saved.bank_bsb && saved.bank_account_number) await proposeFromBill(db, saved)
  return saved
}

// ── Matching ────────────────────────────────────────────────────────────────

export async function setBillMatch(db: SupabaseClient, p: { tenantId: string; userId: string; billId: string; jobId: string | null; workOrderId: string | null; tradeId?: string | null }): Promise<Bill> {
  const bill = await loadBill(db, p.tenantId, p.billId)
  if (bill.status === 'paid') throw new BillError('A paid invoice can\'t be moved.')
  let jobId = p.jobId
  let tradeId = p.tradeId === undefined ? bill.trade_id : p.tradeId
  if (p.workOrderId) {
    const { data: wo } = await db.from('work_orders').select('id, job_id, trade_id').eq('tenant_id', p.tenantId).eq('id', p.workOrderId).maybeSingle()
    if (!wo) throw new BillError('That work order wasn\'t found.')
    jobId = wo.job_id as string
    tradeId = (wo.trade_id as string | null) ?? tradeId
  }
  if (jobId) {
    const { data: job } = await db.from('jobs').select('id, insurer').eq('tenant_id', p.tenantId).eq('id', jobId).maybeSingle()
    if (!job) throw new BillError('That job wasn\'t found.')
    if (job.insurer === FIELD_APP_INSURER) throw new BillError('That\'s a Midcity job — another business. IRC\'s invoices can\'t go on it.')
  }
  if (tradeId) {
    const { data: trade } = await db.from('trades').select('id').eq('tenant_id', p.tenantId).eq('id', tradeId).maybeSingle()
    if (!trade) throw new BillError('That trade wasn\'t found.')
  }
  const status = bill.status === 'needs_matching' && jobId ? 'received' : !jobId && bill.status === 'received' ? 'needs_matching' : bill.status
  let saved = await save(db, bill, { job_id: jobId, work_order_id: p.workOrderId, trade_id: tradeId ?? null, status, match_source: 'manual', match_candidates: [] })
  saved = { ...saved, flags: await refreshFlags(db, saved) }
  // The work order it left, and the one it joined, are both checked again
  await refreshRelated(db, bill)
  await refreshRelated(db, saved)
  if (saved.job_id && saved.communication_id) {
    await db.from('communications').update({ job_id: saved.job_id, source: 'auto_linked' }).eq('tenant_id', p.tenantId).eq('id', saved.communication_id).is('job_id', null)
  }
  if (saved.bank_bsb && saved.bank_account_number && saved.trade_id !== bill.trade_id) await proposeFromBill(db, saved)

  const proposed = (bill.ai_reading as { match?: unknown } | null)?.match ?? { trade_id: bill.trade_id, job_id: bill.job_id, work_order_id: bill.work_order_id }
  const situation = await billSituation(db, saved)
  await recordLearning(db, {
    tenantId: p.tenantId, feature: BILL_MATCH_FEATURE, sourceTable: 'bills', sourceId: bill.id, situation, situationText: describe(saved, situation),
    proposed, final: { trade_id: saved.trade_id, job_id: saved.job_id, work_order_id: saved.work_order_id },
    changes: [`Matched by hand${bill.job_id ? ' (the AI had another job or work order)' : ' (the AI hadn\'t matched it)'}`], outcome: 'edited', kind: saved.kind, userId: p.userId,
  })
  return saved
}

// ── Decisions ───────────────────────────────────────────────────────────────

export async function approveBill(db: SupabaseClient, p: {
  tenantId: string
  userId: string
  billId: string
  overAllocationReason?: OverAllocationReason | null
  note?: string | null
  /** Flag codes the owner ticked as checked */
  acknowledged?: string[]
}): Promise<Bill> {
  const bill = await loadBill(db, p.tenantId, p.billId)
  if (bill.status === 'needs_matching' || !bill.job_id) throw new BillError('Put it on a job first.')
  if (bill.status === 'approved') return bill
  if (bill.status !== 'received') throw new BillError(`It's ${bill.status === 'rejected' ? 'declined' : bill.status} — undo that first.`)
  // Checked again now, so a decision never rests on stale flags
  const flags = await refreshFlags(db, bill)
  if (payable(bill) == null) throw new BillError('There\'s no amount on it yet — fill in the amounts first.')
  const over = flags.find(f => f.code === 'over_allocation')
  if (over && !(p.overAllocationReason && OVER_ALLOCATION_REASONS.includes(p.overAllocationReason))) {
    throw new BillError(`It's over the allocation: ${over.message} Say why you're approving it (variation, scope change, or we wear it).`)
  }
  const unticked = flags.filter(f => ACKNOWLEDGE_FLAGS.includes(f.code) && !(p.acknowledged ?? []).includes(f.code))
  if (unticked.length) throw new BillError(`Tick that you've checked: ${unticked.map(f => f.message).join(' ')}`)

  const saved = await save(db, { ...bill, flags }, {
    status: 'approved', decided_at: new Date().toISOString(), decided_by: p.userId,
    over_allocation_reason: over ? p.overAllocationReason ?? null : null, decision_note: p.note?.trim() || null, decline_reason: null,
  })
  await refreshRelated(db, saved)
  // Approved as a variation: the extra is the insurer's — a to-do to claim it (§28.7)
  if (over && p.overAllocationReason === 'variation') {
    const cardId = await raiseVariationClaim(db, saved, over, p.userId)
    if (cardId) saved.variation_card_id = cardId
  }

  const situation = await billSituation(db, { ...saved, flags })
  const edits = readChanges(saved)
  await recordLearning(db, {
    tenantId: p.tenantId, feature: BILL_READ_FEATURE, sourceTable: 'bills', sourceId: bill.id, situation, situationText: describe(saved, situation),
    proposed: bill.ai_reading, final: Object.fromEntries(READ_FIELDS.map(f => [f, saved[f]])), changes: edits, outcome: edits.length ? 'edited' : 'accepted', kind: saved.kind, userId: p.userId,
  })
  if (saved.match_source !== 'manual') {
    await recordLearning(db, {
      tenantId: p.tenantId, feature: BILL_MATCH_FEATURE, sourceTable: 'bills', sourceId: bill.id, situation, situationText: describe(saved, situation),
      proposed: (bill.ai_reading as { match?: unknown } | null)?.match ?? null, final: { trade_id: saved.trade_id, job_id: saved.job_id, work_order_id: saved.work_order_id }, outcome: 'accepted', kind: saved.kind, userId: p.userId,
    })
  }
  await recordLearning(db, {
    tenantId: p.tenantId, feature: BILL_DECISION_FEATURE, sourceTable: 'bills', sourceId: bill.id, situation, situationText: describe(saved, situation),
    proposed: { flags: flags.map(f => f.code) }, final: { decision: 'approved', over_allocation_reason: saved.over_allocation_reason },
    outcome: 'accepted', instruction: p.note ?? undefined, kind: saved.kind, userId: p.userId,
  })
  return saved
}

/** A bill in a payment run that isn't paid yet can't change under it: take it out of the run first */
function notInRun(bill: Bill) {
  if (bill.payment_run_id && bill.status === 'approved') throw new BillError('It\'s in a payment run — take it out of the run first.')
}

function payable(b: Bill): number | null {
  const v = b.amount_to_pay ?? b.amount_inc_gst
  return v == null ? null : Number(v)
}

export async function declineBill(db: SupabaseClient, p: { tenantId: string; userId: string; billId: string; reason: string; note?: string | null }): Promise<Bill> {
  const bill = await loadBill(db, p.tenantId, p.billId)
  notInRun(bill)
  if (bill.status === 'paid') throw new BillError('A paid invoice can\'t be declined.')
  if (!p.reason?.trim()) throw new BillError('Say why it\'s declined.')
  const saved = await save(db, bill, { status: 'rejected', decided_at: new Date().toISOString(), decided_by: p.userId, decline_reason: p.reason.trim().slice(0, 300), decision_note: p.note?.trim() || null })
  await refreshRelated(db, saved)
  const situation = await billSituation(db, saved)
  await recordLearning(db, {
    tenantId: p.tenantId, feature: BILL_DECISION_FEATURE, sourceTable: 'bills', sourceId: bill.id, situation, situationText: describe(saved, situation),
    proposed: { flags: saved.flags.map(f => f.code) }, final: { decision: 'declined', reason: saved.decline_reason },
    outcome: 'skipped', instruction: [p.reason, p.note].filter(Boolean).join(' — '), kind: saved.kind, userId: p.userId,
  })
  return saved
}

export async function holdBill(db: SupabaseClient, p: { tenantId: string; userId: string; billId: string; onHold: boolean; note?: string | null }): Promise<Bill> {
  const bill = await loadBill(db, p.tenantId, p.billId)
  notInRun(bill)
  if (bill.status === 'paid') throw new BillError('A paid invoice can\'t be put on hold.')
  return save(db, bill, { on_hold: p.onHold, ...(p.note ? { decision_note: p.note.trim() } : {}) })
}

/** Undo an approval or a decline: back to needing approval */
export async function reopenBill(db: SupabaseClient, p: { tenantId: string; userId: string; billId: string; reason?: string | null }): Promise<Bill> {
  const bill = await loadBill(db, p.tenantId, p.billId)
  notInRun(bill)
  if (bill.status === 'paid') throw new BillError('It\'s been paid — that can\'t be undone here.')
  if (bill.status !== 'approved' && bill.status !== 'rejected') return bill
  const approvedItself = !!bill.auto_approved && bill.status === 'approved'
  let saved = await save(db, bill, { status: bill.job_id ? 'received' : 'needs_matching', decided_at: null, decided_by: null, over_allocation_reason: null, decline_reason: null, auto_approved: false })
  saved = { ...saved, flags: await refreshFlags(db, saved) }
  await refreshRelated(db, saved)
  // It approved itself: Done for you shows it undone and the trade's auto-approve goes off (§28.10)
  if (approvedItself) await autoApprovalUndone(db, saved, p.userId, p.reason)
  return saved
}

/** Plain words for the decline email to the trade, for the owner to edit before it's sent */
export function declineDraft(bill: Pick<Bill, 'invoice_number' | 'supplier_name'>, reason: string, extra?: { allocation?: number | null; jobNumber?: string | null; address?: string | null }): string {
  const ref = bill.invoice_number ? `invoice ${bill.invoice_number}` : 'your invoice'
  const where = [extra?.jobNumber, extra?.address].filter(Boolean).join(', ')
  const money = (n: number) => `$${n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  const why = reason.startsWith('Over')
    ? `it's more than the amount on the work order${extra?.allocation ? ` (${money(extra.allocation)} + GST)` : ''}. If extra work was agreed, please reply with the details, or send an invoice for the work order amount`
    : reason.startsWith('Duplicate') ? 'it looks like a duplicate of one we already have'
      : reason.startsWith('Wrong job') ? 'we can\'t match it to work we gave you — please check the job and work order number'
        : reason.startsWith('Missing') ? 'it\'s missing details we need — please make sure it\'s a tax invoice with your ABN and our work order number'
          : reason.startsWith('Work not complete') ? 'the work isn\'t complete yet — please send it once it is'
            : 'of the reason below'
  return `Hi${bill.supplier_name ? ` ${bill.supplier_name}` : ''},\n\nThanks for ${ref}${where ? ` for ${where}` : ''}. We can't process it as it is, because ${why}.\n\nThanks`
}
