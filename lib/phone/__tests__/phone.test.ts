import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// The business phone (lib/phone): numbers, Twilio's signature, texts in and
// out, and what calls are told to do.

const sendSms = vi.fn(async (_p: { from: string; to: string; body: string }) => ({ sid: 'SM1', status: 'queued' }))
const createCall = vi.fn(async (_p: { from: string; to: string; url: string }) => ({ sid: 'CA9', status: 'queued' }))
vi.mock('@/lib/phone/twilio', async orig => ({ ...(await orig<typeof import('@/lib/phone/twilio')>()), sendSms: (p: never) => sendSms(p), createCall: (p: never) => createCall(p) }))
const notify = vi.fn(async (..._a: unknown[]) => 1)
vi.mock('@/lib/phone/push', () => ({ notifyPhoneUsers: (...a: unknown[]) => notify(...a) }))
const gmailSend = vi.fn(async (..._a: unknown[]) => ({}))
vi.mock('@/lib/gmail/client', () => ({ getGmailClient: () => ({ users: { messages: { send: (...a: unknown[]) => gmailSend(...a) } } }) }))

const { toE164, canText, displayPhone } = await import('../numbers')
const { validTwilioSignature, xmlEscape } = await import('../twilio')
const { sendText, receiveText, listConversations, PhoneError } = await import('../texts')
const { incomingCall, afterDial, screenAnswerTwiml, bridgeTwiml, startCall } = await import('../calls')
const { emailUnreadTexts } = await import('../unread-email')

let db: Record<string, Row[]>
const line = {
  id: 'line1', tenant_id: 't1', number: '+61400000000', label: null, ring_user_ids: ['u1', 'u2'], ring_seconds: 20,
  screen_calls: true, show_caller: 'caller', voicemail_greeting: null, unread_email_minutes: 20, unread_email_to: 'kyle@example.com',
  active: true, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
}
const client = () => fakeSupabase(db) as never

beforeEach(() => {
  vi.clearAllMocks()
  db = {
    phone_lines: [{ ...line }],
    users: [{ id: 'u1', tenant_id: 't1', name: 'Kyle', phone: '0411 111 111' }, { id: 'u2', tenant_id: 't1', name: 'Sam', phone: '0422 222 222' }, { id: 'u3', tenant_id: 't1', name: 'No phone', phone: null }],
    trades: [{ id: 'tr1', tenant_id: 't1', business_name: 'True Fix Plumbing', primary_contact: 'Dave', contact_mobile: '0433 333 333', contact_office: null }],
    jobs: [
      { id: 'j1', tenant_id: 't1', job_number: 'IRC1001', insured_name: 'Jane Smith', insured_phone: '0412 345 678', contacts: [], insurer: 'Suncorp', created_at: '2026-11-01T00:00:00Z' },
      { id: 'j2', tenant_id: 't1', job_number: 'MC1', insured_name: 'Midcity person', insured_phone: '0499 999 999', contacts: [], insurer: 'Midcity', created_at: '2026-11-02T00:00:00Z' },
    ],
    communications: [],
  }
})

describe('numbers', () => {
  it('reads Australian numbers however they are typed', () => {
    expect(toE164('0412 345 678')).toBe('+61412345678')
    expect(toE164('+61 412 345 678')).toBe('+61412345678')
    expect(toE164('+61 0412 345 678')).toBe('+61412345678')
    expect(toE164('(08) 9123 4567')).toBe('+61891234567')
    expect(toE164('61412345678')).toBe('+61412345678')
    expect(toE164('412345678')).toBe('+61412345678')
    expect(toE164('12345')).toBeNull()
    expect(toE164('')).toBeNull()
  })
  it('knows mobiles can get texts and landlines cannot', () => {
    expect(canText('+61412345678')).toBe(true)
    expect(canText('+61891234567')).toBe(false)
    expect(canText('+611300123456')).toBe(false)
  })
  it('shows numbers the Australian way', () => {
    expect(displayPhone('+61412345678')).toBe('0412 345 678')
    expect(displayPhone('+61891234567')).toBe('(08) 9123 4567')
  })
})

describe('Twilio signature', () => {
  it('matches the example in Twilio’s security docs', () => {
    const params = { CallSid: 'CA1234567890ABCDE', Caller: '+12349013030', Digits: '1234', From: '+12349013030', To: '+18005551212' }
    expect(validTwilioSignature('https://mycompany.com/myapp.php?foo=1&bar=2', params, '0/KCTR6DLpKmkAf8muzZqo1nDgQ=', '12345')).toBe(true)
    expect(validTwilioSignature('https://mycompany.com/myapp.php?foo=1&bar=2', { ...params, Digits: '9' }, '0/KCTR6DLpKmkAf8muzZqo1nDgQ=', '12345')).toBe(false)
    expect(validTwilioSignature('https://x', {}, null, '12345')).toBe(false)
  })
  it('escapes what goes into TwiML', () => {
    expect(xmlEscape('Tom & "Jerry" <x>')).toBe('Tom &amp; &quot;Jerry&quot; &lt;x&gt;')
  })
})

describe('texts', () => {
  it('sends from the business number and files it on the insured’s job', async () => {
    const sent = await sendText(client(), { tenantId: 't1', userId: 'u1', to: '0412 345 678', body: 'Running 10 min late' })
    expect(sendSms).toHaveBeenCalledWith(expect.objectContaining({ from: '+61400000000', to: '+61412345678', body: 'Running 10 min late' }))
    expect(sent).toMatchObject({ to: '+61412345678', name: 'Jane Smith', jobId: 'j1', jobNumber: 'IRC1001' })
    expect(db.communications[0]).toMatchObject({ type: 'sms', direction: 'outbound', source: 'phone', job_id: 'j1', contact_type: 'insured', provider_sid: 'SM1', created_by: 'u1' })
  })
  it('names a trade from the directory', async () => {
    const sent = await sendText(client(), { tenantId: 't1', userId: 'u1', to: '0433333333', body: 'Hi Dave' })
    expect(sent.name).toBe('Dave (True Fix Plumbing)')
    expect(db.communications[0].contact_type).toBe('trade')
  })
  it('leaves Midcity’s jobs out', async () => {
    const sent = await sendText(client(), { tenantId: 't1', userId: 'u1', to: '0499 999 999', body: 'Hello' })
    expect(sent.jobId).toBeNull()
  })
  it('refuses landlines, empty texts and a tenant with no number — before anything is sent', async () => {
    await expect(sendText(client(), { tenantId: 't1', userId: 'u1', to: '(08) 9123 4567', body: 'x' })).rejects.toBeInstanceOf(PhoneError)
    await expect(sendText(client(), { tenantId: 't1', userId: 'u1', to: '0412345678', body: '  ' })).rejects.toBeInstanceOf(PhoneError)
    db.phone_lines = []
    await expect(sendText(client(), { tenantId: 't1', userId: 'u1', to: '0412345678', body: 'x' })).rejects.toThrow(/no business number/)
    expect(sendSms).not.toHaveBeenCalled()
  })
  it('saves an incoming text once, on the job, unread, and notifies phones', async () => {
    const got = await receiveText(client(), line as never, { from: '+61412345678', body: 'Tuesday works', sid: 'SMin', media: 0 })
    expect(got?.match.jobNumber).toBe('IRC1001')
    expect(db.communications[0]).toMatchObject({ direction: 'inbound', job_id: 'j1', content: 'Tuesday works' })
    expect(db.communications[0].read_at ?? null).toBeNull()
    expect(notify).toHaveBeenCalledWith(expect.anything(), 't1', 'send.texts', expect.objectContaining({ title: 'Jane Smith · IRC1001', body: 'Tuesday works' }))
    expect(await receiveText(client(), line as never, { from: '+61412345678', body: 'Tuesday works', sid: 'SMin', media: 0 })).toBeNull()
    expect(db.communications).toHaveLength(1)
  })
  it('lists conversations with what is waiting', async () => {
    await receiveText(client(), line as never, { from: '+61412345678', body: 'One', sid: 'a', media: 0 })
    await receiveText(client(), line as never, { from: '+61412345678', body: 'Two', sid: 'b', media: 0 })
    await sendText(client(), { tenantId: 't1', userId: 'u1', to: '0433333333', body: 'Hi' })
    const convs = await listConversations(client(), 't1')
    const jane = convs.find(c => c.number === '+61412345678')!
    expect(jane).toMatchObject({ name: 'Jane Smith', jobNumber: 'IRC1001', unread: 2 })
    expect(convs.find(c => c.number === '+61433333333')!.unread).toBe(0)
  })
})

describe('calls', () => {
  it('rings everyone’s phones with press 1 to answer, showing the caller', async () => {
    const xml = await incomingCall(client(), line as never, { from: '+61412345678', sid: 'CAin' })
    expect(xml).toContain('<Number url="https://insurance-building-system.vercel.app/api/webhooks/twilio/voice/screen?c=')
    expect(xml).toContain('>+61411111111</Number>')
    expect(xml).toContain('>+61422222222</Number>')
    expect(xml).toContain('callerId="+61412345678"')
    expect(xml).toContain('timeout="20"')
    expect(db.communications[0]).toMatchObject({ type: 'phone', direction: 'inbound', delivery_status: 'ringing', job_id: 'j1' })
    expect(notify).toHaveBeenCalledWith(expect.anything(), 't1', 'phone.calls', expect.objectContaining({ urgent: true }))
  })
  it('by default you just pick up: no press 1, ring time from the line', async () => {
    const xml = await incomingCall(client(), { ...line, screen_calls: false, ring_seconds: 15 } as never, { from: '+61412345678', sid: 'CAin2' })
    expect(xml).not.toContain('voice/screen')
    expect(xml).toContain('<Number>+61411111111</Number>')
    expect(xml).toContain('timeout="15"')
    expect(xml).toContain('voice/after-dial')
  })
  it('goes straight to voicemail when no one’s phone is set to ring', async () => {
    const xml = await incomingCall(client(), { ...line, ring_user_ids: ['u3'] } as never, { from: '+61412345678', sid: 'CAin' })
    expect(xml).toContain('<Record')
    expect(xml).not.toContain('<Dial')
  })
  it('after the ringing: answered is logged, unanswered goes to voicemail and shows as missed', async () => {
    db.communications.push({ id: 'c1', tenant_id: 't1', type: 'phone', contact_detail: '+61412345678' })
    const call = { id: 'c1', tenant_id: 't1', contact_detail: '+61412345678', contact_name: 'Jane', job_id: 'j1', delivery_status: 'ringing' }
    expect(await afterDial(client(), call, line as never, { status: 'completed', seconds: 42 })).toContain('<Hangup/>')
    expect(db.communications[0]).toMatchObject({ delivery_status: 'answered', call_seconds: 42 })
    expect(await afterDial(client(), call, line as never, { status: 'no-answer', seconds: null })).toContain('<Record')
    expect(db.communications[0]).toMatchObject({ delivery_status: 'missed', read_at: null })
  })
  it('only connects when 1 is pressed', () => {
    expect(screenAnswerTwiml('1')).not.toContain('Hangup')
    expect(screenAnswerTwiml('2')).toContain('<Hangup/>')
    expect(screenAnswerTwiml(null)).toContain('<Hangup/>')
  })
  it('an outgoing call rings your own phone first, from the business number', async () => {
    const call = await startCall(client(), { tenantId: 't1', userId: 'u1', to: '0412 345 678' })
    expect(createCall).toHaveBeenCalledWith(expect.objectContaining({ from: '+61400000000', to: '+61411111111' }))
    expect(call).toMatchObject({ to: '+61412345678', name: 'Jane Smith', yourPhone: '+61411111111' })
    const xml = bridgeTwiml({ id: call.id, tenant_id: 't1', contact_detail: '+61412345678', contact_name: 'Jane Smith', job_id: 'j1', delivery_status: 'calling-you' }, line as never)
    expect(xml).toContain('<Gather')
    expect(xml).toContain('Press 1 to call Jane Smith')
  })
  it('an outgoing call without press 1 dials straight away, but never from your voicemail', async () => {
    const plain = { ...line, screen_calls: false, ring_seconds: 15 }
    db.phone_lines = [plain]
    const call = await startCall(client(), { tenantId: 't1', userId: 'u1', to: '0412 345 678' })
    expect(createCall).toHaveBeenCalledWith(expect.objectContaining({ machineDetection: true, timeout: 15 }))
    const row = { id: call.id, tenant_id: 't1', contact_detail: '+61412345678', contact_name: 'Jane Smith', job_id: 'j1', delivery_status: 'calling-you' }
    expect(bridgeTwiml(row, plain as never, 'human')).toContain('<Number>+61412345678</Number>')
    expect(bridgeTwiml(row, plain as never, 'machine_start')).toBe(bridgeTwiml(row, plain as never, 'fax'))
    expect(bridgeTwiml(row, plain as never, 'machine_end_beep')).not.toContain('<Dial')
  })
  it('can’t start a call without your own mobile', async () => {
    await expect(startCall(client(), { tenantId: 't1', userId: 'u3', to: '0412345678' })).rejects.toThrow(/own mobile/)
    expect(createCall).not.toHaveBeenCalled()
  })
})

describe('unread texts by email', () => {
  it('emails texts unread past the line’s minutes, once', async () => {
    const now = new Date('2026-12-19T10:00:00Z')
    db.communications.push(
      { id: 'old', tenant_id: 't1', type: 'sms', source: 'phone', direction: 'inbound', read_at: null, unread_emailed_at: null, contact_name: 'Jane', contact_detail: '+61412345678', content: 'Call me', created_at: '2026-12-19T09:30:00Z' },
      { id: 'new', tenant_id: 't1', type: 'sms', source: 'phone', direction: 'inbound', read_at: null, unread_emailed_at: null, contact_detail: '+61433333333', content: 'Just now', created_at: '2026-12-19T09:55:00Z' },
      { id: 'read', tenant_id: 't1', type: 'sms', source: 'phone', direction: 'inbound', read_at: '2026-12-19T09:31:00Z', unread_emailed_at: null, contact_detail: '+61433333333', content: 'Seen', created_at: '2026-12-19T09:20:00Z' },
    )
    expect(await emailUnreadTexts(client(), now)).toEqual({ emailed: 1, errors: [] })
    expect(gmailSend).toHaveBeenCalledTimes(1)
    expect(db.communications.find(c => c.id === 'old')!.unread_emailed_at).toBe(now.toISOString())
    expect(await emailUnreadTexts(client(), now)).toEqual({ emailed: 0, errors: [] })
  })
})
