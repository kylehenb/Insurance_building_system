// Whether an inbound email really came from the domain in its From line.
//
// Anyone can put any name and address in From. What can't be faked is the
// receiving server's own verdict: Gmail checks SPF, DKIM and DMARC and puts the
// result in an Authentication-Results header at the top of the message. A
// sender can add their own Authentication-Results lower down to look verified,
// so only the first one is read, and only if Gmail (mx.google.com) wrote it.
//
// Verified means DMARC passed, or DKIM or SPF passed for a domain aligned with
// the From domain (the same domain, or one a subdomain of the other).

export interface SenderAuth {
  verified: boolean
  /** Short human-readable result, e.g. "dmarc=pass" or "spf=fail, dkim=none" */
  summary: string
}

const GMAIL_AUTHSERV = 'mx.google.com'

type Header = { name?: string | null; value?: string | null }

const domainOf = (address: string) => (address.split('@').pop() ?? '').trim().toLowerCase().replace(/[>.\s]+$/, '')

/** The same domain, or one a subdomain of the other. */
export function domainsAligned(a: string, b: string): boolean {
  a = a.toLowerCase(); b = b.toLowerCase()
  if (!a || !b) return false
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)
}

/** Results like "dkim=pass header.i=@x.com" from one Authentication-Results value. */
function results(value: string): { method: string; result: string; props: Record<string, string> }[] {
  return value.split(';').slice(1).map(part => {
    const m = part.trim().match(/^([a-z0-9-]+)\s*=\s*([a-z]+)/i)
    if (!m) return null
    const props: Record<string, string> = {}
    for (const p of part.matchAll(/\b([a-z]+\.[a-z-]+)=("?)([^\s";]+)\2/gi)) props[p[1].toLowerCase()] = p[3]
    return { method: m[1].toLowerCase(), result: m[2].toLowerCase(), props }
  }).filter((r): r is NonNullable<typeof r> => r !== null)
}

export function senderAuth(headers: Header[] | null | undefined, fromEmail: string): SenderAuth {
  const fromDomain = domainOf(fromEmail)
  const first = (headers ?? []).find(h => h.name?.toLowerCase() === 'authentication-results')
  const value = first?.value ?? ''
  const authserv = value.split(';')[0]?.trim().toLowerCase() ?? ''
  if (!value || authserv !== GMAIL_AUTHSERV) {
    return { verified: false, summary: 'no authentication result from Gmail' }
  }
  if (!fromDomain) return { verified: false, summary: 'no sender address' }

  const rs = results(value)
  const pick = (method: string) => rs.find(r => r.method === method)
  const dmarc = pick('dmarc')
  const dkims = rs.filter(r => r.method === 'dkim')
  const spf = pick('spf')

  const dkimAligned = dkims.some(r => {
    if (r.result !== 'pass') return false
    const d = r.props['header.d'] ?? domainOf(r.props['header.i'] ?? '')
    return domainsAligned(d, fromDomain)
  })
  const spfAligned = spf?.result === 'pass' && domainsAligned(domainOf(spf.props['smtp.mailfrom'] ?? ''), fromDomain)
  const verified = dmarc?.result === 'pass' || dkimAligned || spfAligned

  const summary = [
    `dmarc=${dmarc?.result ?? 'none'}`,
    `dkim=${dkims.length ? dkims.map(r => r.result).join('/') : 'none'}${dkims.some(r => r.result === 'pass') && !dkimAligned ? ' (other domain)' : ''}`,
    `spf=${spf?.result ?? 'none'}${spf?.result === 'pass' && !spfAligned ? ' (other domain)' : ''}`,
  ].join(', ')
  return { verified, summary }
}

/**
 * Whether a From address matches a client's sender rule. A domain rule matches
 * the domain itself or a subdomain of it — not any domain that merely contains
 * it ("notcrawco.com.au", "crawco.com.au.evil.com"). Display-name rules never
 * match: anyone can type any name into From (the type stays so old rows load).
 */
export function senderMatchesPattern(
  fromEmail: string,
  pattern: { type: 'domain' | 'email' | 'display_name'; value: string; active: boolean },
): boolean {
  if (!pattern.active) return false
  const email = fromEmail.toLowerCase().trim()
  const val = pattern.value.toLowerCase().trim().replace(/^@/, '')
  if (!val || !email.includes('@')) return false
  if (pattern.type === 'domain') {
    const domain = domainOf(email)
    return domain === val || domain.endsWith(`.${val}`)
  }
  if (pattern.type === 'email') return email === val
  return false
}

type FlaggableOrder = { parseStatus: 'auto_parsed' | 'needs_review'; data: { notes?: string | null } }

/**
 * An order from a sender Gmail couldn't verify (SPF, DKIM and DMARC all failed
 * or missing) may be forged: it's never auto_parsed, and its notes say why, so
 * whoever lodges it checks with the insurer first. It still comes through, so
 * a real order from a badly set-up mail server isn't lost.
 */
export function flagUnverifiedSender<T extends FlaggableOrder>(
  parsed: T,
  msg: { fromEmail: string; senderVerified?: boolean; senderAuth?: string },
): T {
  if (msg.senderVerified === true) return parsed
  console.warn(`[email-inbound] order from unverified sender ${msg.fromEmail} (${msg.senderAuth ?? 'not checked'})`)
  const warning = `⚠ Sender not verified: Gmail could not confirm this email really came from ${msg.fromEmail} (${msg.senderAuth ?? 'not checked'}). Check with the insurer before lodging.`
  const notes = parsed.data.notes ? `${warning}\n\n${parsed.data.notes}` : warning
  return { ...parsed, parseStatus: 'needs_review', data: { ...parsed.data, notes } }
}
