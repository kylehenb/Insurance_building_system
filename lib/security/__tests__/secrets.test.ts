import { describe, it, expect, vi, afterEach } from 'vitest'
import { secretMatches, hasCronSecret } from '../secrets'

const req = (authorization?: string) => ({ headers: new Headers(authorization ? { authorization } : {}) })

afterEach(() => vi.unstubAllEnvs())

describe('secretMatches', () => {
  it('accepts only the exact secret', () => {
    expect(secretMatches('abc123', 'abc123')).toBe(true)
    expect(secretMatches('abc124', 'abc123')).toBe(false)
    expect(secretMatches('abc1234', 'abc123')).toBe(false)
    expect(secretMatches('', 'abc123')).toBe(false)
    expect(secretMatches(null, 'abc123')).toBe(false)
  })

  it('never matches when the expected secret is unset or blank', () => {
    expect(secretMatches('', '')).toBe(false)
    expect(secretMatches('', undefined)).toBe(false)
    expect(secretMatches(null, undefined)).toBe(false)
    expect(secretMatches('x', '   ')).toBe(false)
  })

  it('ignores whitespace pasted around the configured value', () => {
    expect(secretMatches('abc123', ' abc123\n')).toBe(true)
  })
})

describe('hasCronSecret', () => {
  it('needs Authorization: Bearer <CRON_SECRET>', () => {
    vi.stubEnv('CRON_SECRET', 'cron-s3cret')
    expect(hasCronSecret(req('Bearer cron-s3cret'))).toBe(true)
    expect(hasCronSecret(req('Bearer cron-s3cre'))).toBe(false)
    expect(hasCronSecret(req('cron-s3cret'))).toBe(false)
    expect(hasCronSecret(req())).toBe(false)
  })

  it('refuses everything when CRON_SECRET is not set', () => {
    vi.stubEnv('CRON_SECRET', '')
    expect(hasCronSecret(req('Bearer '))).toBe(false)
    expect(hasCronSecret(req('Bearer undefined'))).toBe(false)
  })
})
