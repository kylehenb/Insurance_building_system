import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// Every message of a job's conversations on the job: what's missing from the
// feed is recorded, what's there (by Message-ID, or an app-sent email at the
// same time) isn't; the planner sees all of it, the newest emails in full.

const logError = vi.fn(async () => {})
vi.mock('@/lib/health/errors', () => ({ logError }))
vi.mock('@/lib/gmail/client', () => ({ getGmailClient: () => { throw new Error('no Gmail in tests') } }))

const { fillThread, fillJobThreads } = await import('../fill-thread')
const { jobLedger, newPart } = await import('../ledger')

const T0 = Date.parse('2026-12-10T01:00:00Z')
const msg = (id: string, rfc: string, mins: number, sent = false) => ({
  id, labelIds: sent ? ['SENT'] : ['INBOX'], internalDate: String(T0 + mins * 60_000),
  payload: { headers: [{ name: 'Message-ID', value: rfc }, { name: 'From', value: sent ? 'office@insurancerepairco.com.au' : 'don@aimis.com.au' }] },
})
const gmailWith = (messages: Row[]) => ({ users: { threads: { get: vi.fn(async () => ({ data: { messages } })) } } }) as never

let tables: Record<string, Row[]>
beforeEach(() => {
  logError.mockClear()
  tables = {
    communications: [
      { id: 'c1', tenant_id: 't1', job_id: 'j1', type: 'email', thread_id: 'th1', direction: 'inbound', gmail_message_id: '<a@x>', created_at: new Date(T0).toISOString() },
      // Sent from the app: no Message-ID
      { id: 'c2', tenant_id: 't1', job_id: 'j1', type: 'email', thread_id: 'th1', direction: 'outbound', gmail_message_id: null, created_at: new Date(T0 + 62 * 60_000).toISOString() },
    ],
    processed_gmail_messages: [],
  }
})

describe('fillThread', () => {
  it('records only what the feed hasn\'t got, both ways, and claims the app-sent twin', async () => {
    const db = fakeSupabase(tables)
    const record = vi.fn(async () => {})
    const added = await fillThread(db as never, 't1', 'th1', {
      gmail: gmailWith([
        msg('g0', '<early@x>', -600),
        msg('g1', '<a@x>', 0),
        msg('g2', '<reply@x>', 60, true),
        msg('g3', '<gmail-sent@x>', 300, true),
        { ...msg('g4', '<draft@x>', 400, true), labelIds: ['DRAFT'] },
      ]),
      record,
    })
    expect(added).toBe(2)
    expect(record.mock.calls.map(c => [(c as unknown[])[2], (c as unknown[])[3]])).toEqual([['g0', false], ['g3', true]])
    // The app-sent reply is the same email: given its Message-ID, not recorded twice
    expect(tables.communications.find(r => r.id === 'c2')!.gmail_message_id).toBe('<reply@x>')
    expect(tables.processed_gmail_messages.map(r => r.message_id).sort()).toEqual(['g0', 'g3'])
  })

  it('never throws — a Gmail failure is logged', async () => {
    expect(await fillThread(fakeSupabase(tables) as never, 't1', 'th1')).toBe(0)
    expect(logError).toHaveBeenCalledWith('fill-thread', expect.any(Error), expect.anything())
  })
})

describe('fillJobThreads', () => {
  it('asks Gmail only about conversations with more messages than the feed has', async () => {
    tables.mail_threads = [
      { tenant_id: 't1', job_id: 'j1', gmail_thread_id: 'th1', message_count: 4 },
      { tenant_id: 't1', job_id: 'j1', gmail_thread_id: 'th2', message_count: 1 },
    ]
    tables.communications.push({ id: 'c3', tenant_id: 't1', job_id: 'j1', type: 'email', thread_id: 'th2', direction: 'inbound', gmail_message_id: '<b@x>', created_at: new Date(T0).toISOString() })
    const gmail = gmailWith([])
    await fillJobThreads(fakeSupabase(tables) as never, 't1', 'j1', { gmail, record: vi.fn(async () => {}) })
    const asked = (gmail as unknown as { users: { threads: { get: { mock: { calls: { id: string }[][] } } } } }).users.threads.get.mock.calls.map(c => c[0].id)
    expect(asked).toEqual(['th1'])
  })
})

describe('the job\'s history for the planner', () => {
  it('keeps what an email says and drops the thread quoted under it', () => {
    expect(newPart('Thanks — Thursday works.\n\nDon\n\nOn Mon, 8 Dec 2026 at 9:00 am, IRC <office@irc.au> wrote:\n> Can you do Thursday?')).toBe('Thanks — Thursday works.\n\nDon')
    expect(newPart('Approved.\n\nFrom: Kyle\nSent: Monday\nTo: Don\nSubject: Quote')).toBe('Approved.')
    expect(newPart('Fine\n-----Original Message-----\nold')).toBe('Fine')
  })

  it('gives the newest emails in full and older ones as a line', async () => {
    const db = fakeSupabase({
      communications: [
        { id: 'e1', tenant_id: 't1', job_id: 'j1', type: 'email', direction: 'inbound', from_email: 'don@aimis.com.au', subject: 'Old', body_text: 'An older email '.repeat(30), created_at: '2026-12-01T00:00:00Z' },
        { id: 'e2', tenant_id: 't1', job_id: 'j1', type: 'email', direction: 'inbound', from_email: 'don@aimis.com.au', subject: 'New', body_text: 'Line one\nLine two\n\nOn Mon Don wrote:\n> quoted', created_at: '2026-12-09T00:00:00Z' },
      ],
      activity_log: [],
    })
    const lines = await jobLedger(db as never, 't1', 'j1', { limit: 10, fullEmails: 1 })
    expect(lines[0].text).toBe('Email — From don@aimis.com.au: "New":\n    Line one\n    Line two')
    expect(lines[1].text).toMatch(/^Email — From don@aimis.com.au: "Old" — An older email/)
    expect(lines[1].text.length).toBeLessThan(220)
  })
})
