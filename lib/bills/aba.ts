// The ABA (Cemtex direct entry) file NAB Connect takes for a batch payment
// (tech spec §28.9). Pure and tested: settings and lines in, file text out.
//
// Every record is exactly 120 characters, lines end in CRLF:
//   0  descriptive record — the bank, the direct entry user, the date
//   1  one per payment — to BSB / account / name, amount in cents, the
//      reference the trade sees, and who it's from (trace account, remitter)
//   1  (self-balancing only) the matching debit from the account paid from
//   7  file total — net, credits, debits, count of type 1 records
// Text is limited to the characters BECS allows and cut to each field.

export interface AbaSettings {
  /** e.g. NAB */
  bank_code: string
  /** Direct entry user ID (APCA number), 6 digits */
  apca_id: string
  /** Direct entry user name, up to 26 */
  user_name: string
  /** The account paid from (the trace account) */
  from_bsb: string
  from_account: string
  /** Who the trade sees it's from, up to 16 */
  remitter_name: string
  /** Up to 12, e.g. CREDITORS */
  description: string
  /** Add the debit line that balances the file (some NAB setups need it) */
  self_balancing: boolean
}

export interface AbaLine {
  bsb: string
  account_number: string
  account_name: string
  /** Inc GST, dollars */
  amount: number
  /** On the trade's statement, up to 18 */
  reference: string
}

export class AbaError extends Error {}

/** BECS's character set: anything else becomes a space */
export function abaText(value: string): string {
  return value.normalize('NFKD').replace(/[^A-Za-z0-9 &'()*+,\-./]/g, ' ').replace(/\s+/g, ' ').trim()
}

const left = (v: string, n: number) => abaText(v).slice(0, n).padEnd(n, ' ')
const zeros = (v: number | string, n: number) => String(v).padStart(n, '0').slice(-n)
const blank = (n: number) => ' '.repeat(n)
const bsb = (v: string) => {
  const d = v.replace(/\D/g, '')
  if (d.length !== 6) throw new AbaError(`BSB ${v} isn't 6 digits.`)
  return `${d.slice(0, 3)}-${d.slice(3)}`
}
const account = (v: string) => {
  const d = v.replace(/\D/g, '')
  if (d.length < 5 || d.length > 9) throw new AbaError(`Account ${v} isn't 5 to 9 digits.`)
  return d.padStart(9, ' ')
}
export const cents = (dollars: number) => Math.round(dollars * 100)

/** "DDMMYY" from "2026-12-23" */
const abaDate = (iso: string) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso)
  if (!m) throw new AbaError(`${iso} isn't a date.`)
  return `${m[3]}${m[2]}${m[1].slice(2)}`
}

/** What's missing from the settings before a file can be made */
export function abaSettingsProblems(s: Partial<AbaSettings> | null): string[] {
  const out: string[] = []
  if (!s) return ['Fill in the payment settings (NAB direct entry details and the account you pay from).']
  if (!/^[A-Z]{3}$/.test(s.bank_code ?? '')) out.push('The bank code must be 3 letters (NAB).')
  if (!/^\d{6}$/.test(s.apca_id ?? '')) out.push('The direct entry user ID (APCA number) must be 6 digits — NAB gives you this.')
  if (!abaText(s.user_name ?? '')) out.push('Fill in the direct entry user name, as NAB has it.')
  if (!/^\d{6}$/.test((s.from_bsb ?? '').replace(/\D/g, ''))) out.push('The BSB you pay from must be 6 digits.')
  if (!/^\d{5,9}$/.test((s.from_account ?? '').replace(/\D/g, ''))) out.push('The account you pay from must be 5 to 9 digits.')
  if (!abaText(s.remitter_name ?? '')) out.push('Fill in the remitter name (who the trades see it\'s from).')
  return out
}

function detail(l: { bsb: string; account_number: string; account_name: string; cents: number; reference: string; code: '50' | '13' }, s: AbaSettings): string {
  return [
    '1',
    bsb(l.bsb),
    account(l.account_number),
    ' ',
    l.code,
    zeros(l.cents, 10),
    left(l.account_name, 32),
    left(l.reference, 18),
    bsb(s.from_bsb),
    account(s.from_account),
    left(s.remitter_name, 16),
    zeros(0, 8),
  ].join('')
}

export function buildAba(s: AbaSettings, lines: AbaLine[], payDate: string): string {
  const problems = abaSettingsProblems(s)
  if (problems.length) throw new AbaError(problems.join(' '))
  if (!lines.length) throw new AbaError('There\'s nothing to pay in this run.')
  for (const l of lines) {
    if (!(cents(l.amount) > 0)) throw new AbaError(`${l.account_name}: the amount must be more than $0.`)
    if (cents(l.amount) > 9_999_999_999) throw new AbaError(`${l.account_name}: the amount is too large for one payment.`)
    if (!abaText(l.account_name)) throw new AbaError('Every payment needs an account name.')
  }

  const header = [
    '0',
    blank(17),
    '01',
    left(s.bank_code, 3),
    blank(7),
    left(s.user_name, 26),
    zeros(s.apca_id, 6),
    left(s.description || 'CREDITORS', 12),
    abaDate(payDate),
    blank(40),
  ].join('')

  const credits = lines.map(l => detail({ ...l, cents: cents(l.amount), code: '50' }, s))
  const creditTotal = lines.reduce((sum, l) => sum + cents(l.amount), 0)
  const debits = s.self_balancing
    ? [detail({ bsb: s.from_bsb, account_number: s.from_account, account_name: s.remitter_name, cents: creditTotal, reference: s.description || 'CREDITORS', code: '13' }, s)]
    : []
  const debitTotal = s.self_balancing ? creditTotal : 0
  if (creditTotal > 9_999_999_999) throw new AbaError('The run is too large for one file.')

  const footer = [
    '7',
    '999-999',
    blank(12),
    zeros(Math.abs(creditTotal - debitTotal), 10),
    zeros(creditTotal, 10),
    zeros(debitTotal, 10),
    blank(24),
    zeros(credits.length + debits.length, 6),
    blank(40),
  ].join('')

  const records = [header, ...credits, ...debits, footer]
  for (const r of records) if (r.length !== 120) throw new AbaError(`A record came out ${r.length} characters long.`)
  return `${records.join('\r\n')}\r\n`
}

/** The reference on the trade's statement: the invoice number when there's one invoice, else the run */
export function lodgementRef(invoiceNumbers: (string | null)[], runNumber: number): string {
  const nums = invoiceNumbers.filter((n): n is string => !!n && !!abaText(n))
  if (invoiceNumbers.length === 1 && nums.length === 1) return abaText(`INV ${nums[0]}`).slice(0, 18)
  return `IRC PAYMENT ${runNumber}`.slice(0, 18)
}
