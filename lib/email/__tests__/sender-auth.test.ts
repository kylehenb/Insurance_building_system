import { describe, it, expect, vi } from 'vitest'
import { senderAuth, senderMatchesPattern, flagUnverifiedSender, domainsAligned } from '../sender-auth'

const AR = (value: string) => ({ name: 'Authentication-Results', value })
const gmail = (rest: string) => AR(`mx.google.com; ${rest}`)

describe('senderAuth', () => {
  it('trusts a DMARC pass from Gmail', () => {
    const r = senderAuth([gmail('dkim=pass header.i=@crawco.com.au header.s=s1; spf=pass (google.com: domain of a@crawco.com.au designates 1.2.3.4) smtp.mailfrom=a@crawco.com.au; dmarc=pass (p=REJECT sp=REJECT dis=NONE) header.from=crawco.com.au')], 'claims@crawco.com.au')
    expect(r).toEqual({ verified: true, summary: 'dmarc=pass, dkim=pass, spf=pass' })
  })

  it('trusts DKIM or SPF only when aligned with the From domain', () => {
    expect(senderAuth([gmail('dkim=pass header.i=@mail.crawco.com.au; spf=none; dmarc=none')], 'a@crawco.com.au').verified).toBe(true)
    expect(senderAuth([gmail('spf=pass smtp.mailfrom=bounce@crawco.com.au; dmarc=none')], 'a@crawco.com.au').verified).toBe(true)
    const other = senderAuth([gmail('dkim=pass header.i=@sendgrid.net; spf=pass smtp.mailfrom=bounce@sendgrid.net; dmarc=fail header.from=crawco.com.au')], 'a@crawco.com.au')
    expect(other.verified).toBe(false)
    expect(other.summary).toBe('dmarc=fail, dkim=pass (other domain), spf=pass (other domain)')
  })

  it('refuses failures, missing results and results not written by Gmail', () => {
    expect(senderAuth([gmail('dkim=none; spf=softfail smtp.mailfrom=x@crawco.com.au; dmarc=fail')], 'x@crawco.com.au').verified).toBe(false)
    expect(senderAuth([], 'x@crawco.com.au')).toEqual({ verified: false, summary: 'no authentication result from Gmail' })
    expect(senderAuth([AR('evil.example; dmarc=pass header.from=crawco.com.au')], 'x@crawco.com.au').verified).toBe(false)
  })

  it('reads only the topmost result, so a forged one lower down is ignored', () => {
    const headers = [
      gmail('dkim=none; spf=fail smtp.mailfrom=x@evil.com; dmarc=fail header.from=crawco.com.au'),
      gmail('dmarc=pass header.from=crawco.com.au'),
    ]
    expect(senderAuth(headers, 'x@crawco.com.au').verified).toBe(false)
  })

  it('aligns a domain with itself and its subdomains only', () => {
    expect(domainsAligned('crawco.com.au', 'mail.crawco.com.au')).toBe(true)
    expect(domainsAligned('crawco.com.au', 'notcrawco.com.au')).toBe(false)
    expect(domainsAligned('', 'crawco.com.au')).toBe(false)
  })
})

describe('senderMatchesPattern', () => {
  const domain = { type: 'domain' as const, value: 'crawco.com.au', active: true }
  it('matches a domain rule on the domain or a subdomain, not a lookalike', () => {
    expect(senderMatchesPattern('Claims@CrawCo.com.au', domain)).toBe(true)
    expect(senderMatchesPattern('a@au.crawco.com.au', domain)).toBe(true)
    expect(senderMatchesPattern('a@notcrawco.com.au', domain)).toBe(false)
    expect(senderMatchesPattern('a@crawco.com.au.evil.com', domain)).toBe(false)
    expect(senderMatchesPattern('a@crawco.com.au', { ...domain, active: false })).toBe(false)
  })

  it('matches an email rule exactly', () => {
    const email = { type: 'email' as const, value: 'castleinsurance.mailer@primeeco.tech', active: true }
    expect(senderMatchesPattern('castleinsurance.mailer@primeeco.tech', email)).toBe(true)
    expect(senderMatchesPattern('x.castleinsurance.mailer@primeeco.tech', email)).toBe(false)
  })

  it('never matches on display name', () => {
    expect(senderMatchesPattern('anyone@evil.com', { type: 'display_name', value: 'Castle', active: true })).toBe(false)
  })
})

describe('flagUnverifiedSender', () => {
  const order = { parseStatus: 'auto_parsed' as const, data: { notes: 'Urgent' as string | null } }
  it('leaves verified orders alone', () => {
    expect(flagUnverifiedSender(order, { fromEmail: 'a@crawco.com.au', senderVerified: true })).toBe(order)
  })

  it('sends unverified orders to review with a warning in the notes', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const r = flagUnverifiedSender(order, { fromEmail: 'a@crawco.com.au', senderVerified: false, senderAuth: 'dmarc=fail, dkim=none, spf=fail' })
    expect(r.parseStatus).toBe('needs_review')
    expect(r.data.notes).toMatch(/^⚠ Sender not verified: .*a@crawco\.com\.au \(dmarc=fail, dkim=none, spf=fail\)[\s\S]*\n\nUrgent$/)
    expect(flagUnverifiedSender({ ...order, data: { notes: null } }, { fromEmail: 'a@x.com' }).data.notes).toMatch(/not checked/)
  })
})
