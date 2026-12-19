import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { connectNumber } from '../twilio'

// Connecting the Twilio number to IRC (Settings → Check connection, and on save)

const calls: { url: string; init?: RequestInit }[] = []
let numbers: unknown[] = []

beforeEach(() => {
  calls.length = 0
  vi.stubEnv('TWILIO_ACCOUNT_SID', 'AC1')
  vi.stubEnv('TWILIO_AUTH_TOKEN', 'tok')
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    if (!init?.method) return new Response(JSON.stringify({ incoming_phone_numbers: numbers }), { status: 200 })
    return new Response(JSON.stringify({ sid: 'PN1' }), { status: 200 })
  }))
})
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

const urls = { sms: 'https://x/api/webhooks/twilio/sms', voice: 'https://x/api/webhooks/twilio/voice' }

describe('connectNumber', () => {
  it('says when the number isn’t on the account', async () => {
    numbers = []
    expect(await connectNumber('+61400000000', urls)).toMatchObject({ found: false, connected: false })
    expect(calls[0].url).toContain('IncomingPhoneNumbers.json?PhoneNumber=%2B61400000000')
  })
  it('points the number’s texts and calls at IRC', async () => {
    numbers = [{ sid: 'PN1', sms_url: '', voice_url: 'https://demo.twilio.com', capabilities: { sms: true, voice: true } }]
    expect(await connectNumber('+61400000000', urls)).toEqual({ found: true, connected: true, canText: true, canCall: true })
    expect(calls).toHaveLength(2)
    expect(calls[1].url).toContain('/IncomingPhoneNumbers/PN1.json')
    const body = new URLSearchParams(String(calls[1].init!.body))
    expect(body.get('SmsUrl')).toBe(urls.sms)
    expect(body.get('VoiceUrl')).toBe(urls.voice)
    expect(body.get('VoiceMethod')).toBe('POST')
  })
  it('changes nothing when it’s already connected', async () => {
    numbers = [{ sid: 'PN1', sms_url: urls.sms, voice_url: urls.voice }]
    await connectNumber('+61400000000', urls)
    expect(calls).toHaveLength(1)
  })
})
