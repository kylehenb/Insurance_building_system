// Australian bank account details: tidying, checking and comparing them.
// Client-safe. A trade's account is only ever paid once the owner has
// approved it (lib/bills/bank-changes.ts); a different account on an invoice
// is a known scam, so comparisons here are strict.

export interface BankAccount {
  bsb: string
  account_number: string
  account_name?: string | null
}

/** Digits only: "083-004" → "083004" */
export const digits = (value: string | null | undefined): string => (value ?? '').replace(/\D/g, '')

export function normaliseBsb(value: string | null | undefined): string | null {
  const d = digits(value)
  return d.length === 6 ? d : null
}

/** Account numbers are 5–9 digits; leading zeros are kept as printed */
export function normaliseAccount(value: string | null | undefined): string | null {
  const d = digits(value)
  return d.length >= 5 && d.length <= 9 ? d : null
}

/** "083004" → "083-004" */
export const formatBsb = (bsb: string | null | undefined): string => {
  const d = digits(bsb)
  return d.length === 6 ? `${d.slice(0, 3)}-${d.slice(3)}` : (bsb ?? '')
}

/** Problems with details as typed or read, in plain words; [] when they're usable */
export function bankProblems(bsb: string | null | undefined, account: string | null | undefined): string[] {
  const problems: string[] = []
  if (!normaliseBsb(bsb)) problems.push('The BSB must be 6 digits.')
  if (!normaliseAccount(account)) problems.push('The account number must be 5 to 9 digits.')
  return problems
}

/** Same account: same BSB and same account number (leading zeros ignored, as banks do) */
export function sameAccount(a: Pick<BankAccount, 'bsb' | 'account_number'> | null, b: Pick<BankAccount, 'bsb' | 'account_number'> | null): boolean {
  if (!a || !b) return false
  return digits(a.bsb) === digits(b.bsb) && digits(a.account_number).replace(/^0+/, '') === digits(b.account_number).replace(/^0+/, '')
}

/** "…5678": enough to recognise an account without showing it all */
export const maskAccount = (account: string | null | undefined): string => {
  const d = digits(account)
  return d.length > 4 ? `…${d.slice(-4)}` : d
}

// The bank a BSB belongs to, from its first digits. Only the well-known ones;
// anything else shows as not recognised — it's a hint for the person
// checking, not a check in itself.
const BSB_BANKS: [prefix: string, bank: string][] = [
  ['484', 'Suncorp'],
  ['633', 'Bendigo Bank'],
  ['610', 'Adelaide Bank'],
  ['923', 'ING'],
  ['939', 'AMP Bank'],
  ['193', 'Bank of Melbourne'],
  ['105', 'BankSA'],
  ['01', 'ANZ'],
  ['03', 'Westpac'],
  ['73', 'Westpac'],
  ['06', 'Commonwealth Bank'],
  ['76', 'Commonwealth Bank'],
  ['08', 'NAB'],
  ['30', 'Bankwest'],
  ['11', 'St.George'],
  ['33', 'St.George'],
  ['12', 'Bank of Queensland'],
  ['18', 'Macquarie Bank'],
  ['34', 'HSBC'],
]

export function bankForBsb(bsb: string | null | undefined): string | null {
  const d = digits(bsb)
  if (d.length < 2) return null
  return BSB_BANKS.find(([prefix]) => d.startsWith(prefix))?.[1] ?? null
}
