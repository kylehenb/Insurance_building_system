// Trade and supplier invoices — "bills" (tech spec §28). What IRC pays, kept
// apart from `invoices` (what IRC bills insurers). Client-safe: the Bills to
// pay screen imports these.

export const BILL_KINDS = ['deposit', 'progress', 'final', 'supplier'] as const
export type BillKind = typeof BILL_KINDS[number]

export const BILL_KIND_LABELS: Record<BillKind, string> = {
  deposit: 'Deposit',
  progress: 'Progress claim',
  final: 'Final',
  supplier: 'Supplier',
}

export const BILL_STATUSES = ['needs_matching', 'received', 'approved', 'rejected', 'paid'] as const
export type BillStatus = typeof BILL_STATUSES[number]

export const BILL_STATUS_LABELS: Record<BillStatus, string> = {
  needs_matching: 'Needs matching',
  received: 'Needs approval',
  approved: 'Approved',
  rejected: 'Declined',
  paid: 'Paid',
}

/** Why an over-allocation invoice was approved anyway */
export const OVER_ALLOCATION_REASONS = ['variation', 'scope_change', 'absorb'] as const
export type OverAllocationReason = typeof OVER_ALLOCATION_REASONS[number]

export const OVER_ALLOCATION_LABELS: Record<OverAllocationReason, string> = {
  variation: 'Variation (claim from the insurer)',
  scope_change: 'Scope change agreed with the trade',
  absorb: 'We wear it',
}

export const DECLINE_REASONS = [
  'Over the allocated amount',
  'Duplicate — already received',
  'Wrong job or not our work',
  'Missing information (ABN, work order number, not a tax invoice)',
  'Work not complete',
  'Other',
] as const

export type FlagSeverity = 'block' | 'warn' | 'info'

/** One check's result (lib/bills/checks.ts) */
export interface BillFlag {
  code:
    | 'over_allocation'
    | 'duplicate'
    | 'deposit_not_deducted'
    | 'abn_mismatch'
    | 'gst_unexpected'
    | 'bank_changed'
    | 'bank_unverified'
    | 'works_incomplete'
    | 'arithmetic'
    | 'no_work_order'
    | 'no_allocation'
    | 'unreadable'
  severity: FlagSeverity
  message: string
  /** Facts the screen shows with it (amounts, the other bill's id…) */
  detail?: Record<string, unknown>
}

export interface BillLine {
  description: string
  quantity: number | null
  unit_price: number | null
  amount: number | null
}

export interface MatchCandidate {
  job_id: string
  work_order_id: string | null
  job_number: string | null
  address: string | null
  trade_name: string | null
  work_order_ref: string | null
  reason: string
}

export interface SupportItem {
  source: 'email' | 'note' | 'quote' | 'work_order'
  id: string
  date: string | null
  /** Who wrote it (email sender) when known */
  from: string | null
  /** The words that matter, copied exactly */
  quote: string
  why: string
}

/** What was found on the job agreeing to a higher amount (lib/bills/support.ts) */
export interface BillSupport {
  found: boolean
  summary: string
  items: SupportItem[]
  looked_at: { emails: number; notes: number; quotes: number }
  checked_at: string
}

export interface Bill {
  id: string
  tenant_id: string
  job_id: string | null
  work_order_id: string | null
  trade_id: string | null
  supplier_name: string | null
  from_email: string | null
  kind: BillKind
  invoice_number: string | null
  invoice_date: string | null
  stated_due_date: string | null
  received_at: string
  pay_by: string | null
  abn: string | null
  amount_ex_gst: number | null
  gst: number | null
  amount_inc_gst: number | null
  amount_to_pay: number | null
  bank_bsb: string | null
  bank_account_number: string | null
  bank_account_name: string | null
  reference_text: string | null
  site_address: string | null
  description: string | null
  lines: BillLine[]
  status: BillStatus
  on_hold: boolean
  flags: BillFlag[]
  match_candidates: MatchCandidate[]
  match_source: string | null
  ai_reading: unknown
  read_status: 'read' | 'failed' | 'manual'
  communication_id: string | null
  gmail_message_id: string | null
  pdf_storage_path: string | null
  pdf_filename: string | null
  pdf_hash: string | null
  over_allocation_reason: OverAllocationReason | null
  decision_note: string | null
  decline_reason: string | null
  decided_at: string | null
  decided_by: string | null
  paid_at: string | null
  /** What was found on the job agreeing to more (lib/bills/support.ts) */
  support: BillSupport | null
  /** The to-do raised to claim the extra from the insurer (lib/bills/variation.ts) */
  variation_card_id?: string | null
  /** The payment run it's in (lib/bills/runs.ts) */
  payment_run_id?: string | null
  /** Approved by itself (per-trade auto-approve, §28.10) */
  auto_approved?: boolean
  created_at: string
  updated_at: string
}

/** Flags that must each be ticked "I've checked this" before approving */
export const ACKNOWLEDGE_FLAGS: BillFlag['code'][] = ['duplicate', 'deposit_not_deducted', 'unreadable']

/** Whether any flag stops the bill being approved (or paid) without a closer look */
export const hasBlockingFlag = (flags: BillFlag[]): boolean => flags.some(f => f.severity === 'block')

/** The amount that will be paid (inc GST) */
export const payableAmount = (b: Pick<Bill, 'amount_to_pay' | 'amount_inc_gst'>): number =>
  Number(b.amount_to_pay ?? b.amount_inc_gst ?? 0)
