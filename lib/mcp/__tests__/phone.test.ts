import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'

// The business phone by voice (tech spec §29): send_text, list_texts and
// call_phone use the same lib/phone functions as the Phone app.

const sendSms = vi.fn(async (_p: { from: string; to: string; body: string }) => ({ sid: 'SM1', status: 'queued' }))
const createCall = vi.fn(async (_p: { from: string; to: string }) => ({ sid: 'CA1', status: 'queued' }))
vi.mock('@/lib/phone/twilio', async orig => ({ ...(await orig<typeof import('@/lib/phone/twilio')>()), sendSms: (p: never) => sendSms(p), createCall: (p: never) => createCall(p) }))
vi.mock('@/lib/phone/push', () => ({ notifyPhoneUsers: async () => 0 }))

const { sendTextTool, listTextsTool, callPhoneTool } = await import('@/lib/mcp/tools/phone')
const { MCP_TOOLS } = await import('@/lib/mcp/tools')

let tables: Record<string, Row[]>
const ctx = (userId = 'u1') => ({ supabase: fakeSupabase(tables) as never, tenantId: 't1', userId }) as never

beforeEach(() => {
  vi.clearAllMocks()
  tables = {
    phone_lines: [{ id: 'l1', tenant_id: 't1', number: '+61400000000', active: true, ring_user_ids: ['u1'], ring_seconds: 20, screen_calls: true, show_caller: 'caller', created_at: '2026-12-01' }],
    users: [{ id: 'u1', tenant_id: 't1', name: 'Kyle', phone: '0411 111 111' }, { id: 'u2', tenant_id: 't1', name: 'New', phone: null }],
    trades: [],
    jobs: [{
      id: 'j1', tenant_id: 't1', job_number: 'IRC1001', property_address: '1 Main St', insured_name: 'Jane Smith', insured_phone: '0412 345 678', insurer: 'Suncorp',
      contacts: [{ slot: 'insured', name: 'Jane Smith', phone: '0412 345 678', roles: ['insured', 'auth'] }, { slot: 'additional_1', name: 'Tom Tenant', phone: '0455 555 555', roles: ['primary_site'] }],
      created_at: '2026-11-01',
    }],
    communications: [],
  }
})

describe('phone voice tools', () => {
  it('are registered, and the ones that send carry a permission', () => {
    const names = MCP_TOOLS.map(t => t.name)
    expect(names).toEqual(expect.arrayContaining(['send_text', 'list_texts', 'call_phone']))
    expect(sendTextTool.permission).toBe('send.texts')
    expect(callPhoneTool.permission).toBe('phone.calls')
    expect(listTextsTool.permission).toBeUndefined()
  })

  it('send_text with only a job texts its primary site contact, on that job', async () => {
    const out = await sendTextTool.run({ job_number: 'IRC1001', body: 'We’re on our way' }, ctx())
    expect(out.isError).toBeFalsy()
    expect(sendSms).toHaveBeenCalledWith(expect.objectContaining({ from: '+61400000000', to: '+61455555555', body: 'We’re on our way' }))
    expect(out.text).toBe('Text sent to Tom Tenant (0455 555 555) on IRC1001.')
    expect(tables.communications[0]).toMatchObject({ job_id: 'j1', contact_name: 'Tom Tenant' })
  })

  it('send_text asks who to when there is no number or job', async () => {
    const out = await sendTextTool.run({ body: 'Hi' }, ctx())
    expect(out.isError).toBe(true)
    expect(sendSms).not.toHaveBeenCalled()
  })

  it('send_text passes on why a text can’t go', async () => {
    const out = await sendTextTool.run({ to: '(08) 9123 4567', body: 'Hi' }, ctx())
    expect(out).toMatchObject({ isError: true })
    expect(out.text).toMatch(/landline/)
  })

  it('list_texts reads one conversation, and what is waiting', async () => {
    await sendTextTool.run({ to: '0412 345 678', body: 'Booked for Tuesday' }, ctx())
    tables.communications.push({ id: 'in1', tenant_id: 't1', type: 'sms', source: 'phone', direction: 'inbound', contact_detail: '+61412345678', contact_name: 'Jane Smith', content: 'Thanks!', read_at: null, created_at: '2026-12-19T02:00:00Z', job_id: 'j1' })
    const one = await listTextsTool.run({ to: '0412345678' }, ctx())
    expect(one.text).toContain('Jane Smith (0412 345 678), IRC1001')
    expect(one.text).toContain('us: "Booked for Tuesday"')
    expect(one.text).toContain('Jane Smith: "Thanks!"')
    const waiting = await listTextsTool.run({}, ctx())
    expect(waiting.text).toMatch(/^1 waiting:/)
  })

  it('call_phone rings your phone and says so; without your mobile it says what to do', async () => {
    const out = await callPhoneTool.run({ job_number: 'IRC1001' }, ctx())
    expect(createCall).toHaveBeenCalledWith(expect.objectContaining({ to: '+61411111111', from: '+61400000000' }))
    expect(out.text).toContain('Ringing your phone (0411 111 111)')
    expect(out.text).toContain('Tom Tenant')
    const none = await callPhoneTool.run({ to: '0412345678' }, ctx('u2'))
    expect(none).toMatchObject({ isError: true })
    expect(none.text).toMatch(/own mobile/)
  })
})
