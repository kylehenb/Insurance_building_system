// Australian phone numbers, as people type them (0412 345 678, +61 412…,
// (08) 9123 4567) to the one form Twilio and the database use (E.164:
// +61412345678), and back to how a person reads them.

/** E.164 for an Australian (or already international) number; null if it isn't one */
export function toE164(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  const plus = trimmed.startsWith('+')
  const digits = trimmed.replace(/\D/g, '')
  if (!digits) return null
  if (plus) {
    // +61 0412… (a stray trunk zero) → +61412…
    const d = digits.startsWith('610') ? `61${digits.slice(3)}` : digits
    return d.length >= 8 && d.length <= 15 ? `+${d}` : null
  }
  if (digits.startsWith('0011')) return toE164(`+${digits.slice(4)}`)
  // 0412 345 678, 08 9123 4567
  if (digits.length === 10 && digits.startsWith('0')) return `+61${digits.slice(1)}`
  // 61412345678
  if (digits.length === 11 && digits.startsWith('61')) return `+${digits}`
  // 412 345 678 (the 0 left off a mobile)
  if (digits.length === 9 && digits.startsWith('4')) return `+61${digits}`
  return null
}

/** Can it get a text? Australian mobiles (+614…) and overseas numbers; not landlines or 13/1300/1800 */
export function canText(e164: string | null | undefined): boolean {
  if (!e164) return false
  if (e164.startsWith('+61')) return e164.startsWith('+614') && e164.length === 12
  return true
}

/** For people: 0412 345 678, (08) 9123 4567, or the international form */
export function displayPhone(e164: string | null | undefined): string {
  if (!e164) return ''
  if (!e164.startsWith('+61')) return e164
  const local = `0${e164.slice(3)}`
  if (local.length !== 10) return local
  if (local.startsWith('04') || local.startsWith('05')) return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`
  if (local.startsWith('013') || local.startsWith('018')) return `${local.slice(0, 4)} ${local.slice(4, 7)} ${local.slice(7)}`
  return `(${local.slice(0, 2)}) ${local.slice(2, 6)} ${local.slice(6)}`
}

/** The same number however it's written? */
export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = toE164(a)
  return !!x && x === toE164(b)
}
