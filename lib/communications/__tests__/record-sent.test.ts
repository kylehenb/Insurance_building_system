import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase } from '@/lib/mcp/__tests__/fake-supabase'

vi.mock('../match-job', () => ({ matchJob: async () => ({ job_id: null, confidence: 'low' }) }))
vi.mock('../thread-link', () => ({ findThreadJobId: async () => 'j1', linkThreadToJob: async () => {} }))
const { recordSentMessage } = await import('../record-sent')

const sent = (receivedAt: string) => ({
  subject: 'Re: Quote request', from: 'IRC <office@irc.com.au>', fromEmail: 'office@irc.com.au', fromName: 'IRC', to: 'don@aimis.com.au',
  bodyText: 'Hi Don', bodyHtml: '', attachments: [], threadId: 'th1', messageId: 'g1', gmailMessageId: '<g1@x>', receivedAt,
})

describe('recordSentMessage', () => {
  const tables = () => ({
    communications: [{ id: 'app', tenant_id: 't1', thread_id: 'th1', direction: 'outbound', source: 'manual_reply', subject: 'Re: Quote request', created_at: '2026-12-16T22:30:36Z' }],
  })

  it('skips the Gmail copy of a reply sent through the app', async () => {
    const t = tables()
    expect(await recordSentMessage({ db: fakeSupabase(t) as never, tenantId: 't1', msg: sent('2026-12-16T22:30:35Z'), ownDomain: 'irc.com.au' })).toBe('duplicate_app_reply')
    expect(t.communications).toHaveLength(1)
  })

  it('records an earlier email the office sent from Gmail in the same thread', async () => {
    const t = tables()
    expect(await recordSentMessage({ db: fakeSupabase(t) as never, tenantId: 't1', msg: sent('2026-08-18T03:30:50Z'), ownDomain: 'irc.com.au' })).toBe('recorded')
    expect(t.communications).toHaveLength(2)
  })
})
