// Job phase names and labels (lib/jobs/phase.ts works the phases out). Kept
// apart so pages in the browser can show a phase without pulling in the
// server code phase.ts uses (the database, the activity log and what it loads).
// Safe to import in the browser.

// 'assessment' is the report-and-quote phase (after the field app is submitted);
// the key is kept from before Awaiting attendance was split out of it.
export type Phase = 'awaiting_attendance' | 'assessment' | 'awaiting_decision' | 'awaiting_signature' | 'in_repair' | 'invoicing' | 'finished' | 'closed'
export type ClosedReason = 'complete' | 'declined' | 'cancelled' | 'no_decision'
export type PhaseStep =
  | 'book_inspection' | 'attend'
  | 'write_report' | 'submit'
  | 'waiting_on_insurer'
  | 'get_signed' | 'awaiting_signature' | 'awaiting_signature_excess' | 'confirm_signature'
  | 'book_trades' | 'works_underway' | 'record_signoff'
  | 'trade_invoices' | 'invoice_insurer' | 'invoice_fee' | 'awaiting_payment'

/** In the order a job goes through them — the job list sorts by this */
export const PHASES: { key: Phase; label: string; description: string }[] = [
  { key: 'awaiting_attendance', label: 'Awaiting attendance', description: 'Lodged — book the inspection and attend' },
  { key: 'assessment', label: 'Report & quote', description: 'Attended — write the report and quote, and submit them' },
  { key: 'awaiting_decision', label: 'Awaiting decision', description: 'Submitted — waiting on the insurer to approve or decline' },
  { key: 'awaiting_signature', label: 'Awaiting signature', description: 'Approved — the homeowner signs the contract or scope (and pays the excess)' },
  { key: 'in_repair', label: 'In repair', description: 'Signed — trades and works' },
  { key: 'invoicing', label: 'Invoicing', description: 'Works or reports done — send the invoices' },
  { key: 'finished', label: 'Finished', description: 'Nothing left to do — only waiting on payment to be recorded' },
  { key: 'closed', label: 'Closed', description: 'Complete, declined, cancelled or no decision' },
]

export const STEP_LABELS: Record<PhaseStep, string> = {
  book_inspection: 'Book the inspection',
  attend: 'Booked — attend',
  write_report: 'Write the report and quote',
  submit: 'Submit to the insurer',
  waiting_on_insurer: 'Waiting on the insurer',
  get_signed: 'Send for signature',
  awaiting_signature: 'Waiting on signed documents',
  awaiting_signature_excess: 'Waiting on signed documents and the excess',
  confirm_signature: 'Signed — confirm it on the job',
  book_trades: 'Book the trades',
  works_underway: 'Works under way',
  record_signoff: 'Homeowner\'s OK, then the clearance certificate',
  trade_invoices: 'Get the trade invoices in',
  invoice_insurer: 'Invoice the insurer',
  invoice_fee: 'Invoice the report fee',
  awaiting_payment: 'Waiting on payment',
}

export const CLOSED_LABELS: Record<ClosedReason, string> = {
  complete: 'Complete', declined: 'Declined', cancelled: 'Cancelled', no_decision: 'No decision',
}

/** Jobs with nothing left for the office to do: not in the open lists, no planned looks (an email still brings one up) */
export const DONE_PHASES: Phase[] = ['finished', 'closed']
export const isDonePhase = (p: string | null | undefined) => (DONE_PHASES as string[]).includes(p ?? '')

export const phaseLabel = (p: string | null | undefined) => PHASES.find(x => x.key === p)?.label ?? 'Awaiting attendance'

/** Where a phase sits in a job's life (0 first); unknown phases go last */
export const phaseOrder = (p: string | null | undefined) => {
  const i = PHASES.findIndex(x => x.key === p)
  return i < 0 ? PHASES.length : i
}

/** Soft colours for a phase, the same everywhere it's shown (job list pill and row) */
export const PHASE_COLOURS: Record<Phase, { bg: string; text: string; row: string }> = {
  awaiting_attendance: { bg: '#e8f0fa', text: '#3a5f8a', row: '#f7fafd' },
  assessment: { bg: '#f1ecf8', text: '#6a4f8f', row: '#fbf9fd' },
  awaiting_decision: { bg: '#f5f0e8', text: '#6a5a40', row: '#fdfbf8' },
  awaiting_signature: { bg: '#fdf1e4', text: '#9a5b1e', row: '#fefaf5' },
  in_repair: { bg: '#e6f4f1', text: '#2f6f63', row: '#f6fbfa' },
  invoicing: { bg: '#fbf6dc', text: '#7a6a1c', row: '#fefdf5' },
  finished: { bg: '#edf3e6', text: '#55703a', row: '#fafcf7' },
  closed: { bg: '#f3f1ec', text: '#6b6457', row: '#ffffff' },
}

/** "In repair · Book the trades", "Closed · No decision", with "On hold" first when paused */
export function describePhase(j: { phase: string | null; phase_step: string | null; closed_reason: string | null; override_stage?: string | null }): string {
  const head = phaseLabel(j.phase)
  const tail = j.phase === 'closed'
    ? CLOSED_LABELS[j.closed_reason as ClosedReason] ?? null
    : STEP_LABELS[j.phase_step as PhaseStep] ?? null
  return `${j.override_stage === 'on_hold' ? 'On hold — ' : ''}${head}${tail ? ` · ${tail}` : ''}`
}
