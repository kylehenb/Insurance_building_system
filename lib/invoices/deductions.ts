// The deductions IRC itself puts on an invoice for approved quotes, taken off
// after GST. generateInvoice writes them, voidInvoice takes them off again, and
// the accounting sync tells them apart by these descriptions.

/** The excess the homeowner was invoiced */
export const EXCESS_DEDUCTION = 'Policy Excess Payment Received'

const ALREADY_INVOICED = 'Already invoiced — '

/**
 * An earlier invoice for the works, on a balance invoice: what it billed before
 * the excess came off it, which is also what the accounting system holds.
 */
export const alreadyInvoicedDeduction = (invoiceRef: string | null, excessTakenOff = 0) =>
  `${ALREADY_INVOICED}${invoiceRef ?? 'earlier invoice'}${excessTakenOff > 0 ? ' (before excess)' : ''}`
export const isAlreadyInvoiced = (description: string | null | undefined) => !!description?.startsWith(ALREADY_INVOICED)

/** Invoice types that bill the approved quotes. Reports, make safes, custom and variations are billed on top of them. */
export const QUOTE_INVOICE_TYPES = ['quoted_amounts', 'repair']
