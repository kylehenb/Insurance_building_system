import type { SupabaseClient } from '@supabase/supabase-js'
import { getGmailClient } from '@/lib/gmail/client'
import { extractMessageParts, getFullMessage } from '@/lib/gmail/messages'
import { logError } from '@/lib/health/errors'
import { recordInboxMessage } from './inbound-email'
import { recordSentMessage } from './record-sent'

// Every message of a job's conversations on the job (tech spec §23.16, §26):
// a conversation is linked to a job by one message (the latest incoming one
// when it's filed, or the one that matched), and the rest of it — earlier
// emails both ways, replies sent from Gmail while the webhook was down — never
// reached the job's feed, so the job's planner never saw them. Filling a
// conversation records each message the feed doesn't have, the way the
// webhook would have (incoming: recordInboxMessage; sent by the office:
// recordSentMessage), so they inherit the job through the thread.
//
// The feed's emails carry the RFC 822 Message-ID (gmail_message_id), except
// replies and work orders sent from the app, which have none: a message is
// taken as on the feed when its Message-ID is, or when an email the same way
// round with no Message-ID sits in the thread within a few minutes of it —
// that row is then given the Message-ID, so it's matched straight away next
// time.

const OWN_DOMAIN = 'insurancerepairco.com.au'
/** How close an app-sent (or parsed) email's time is to its Gmail message, to count as the same */
const SAME_EMAIL_MS = 10 * 60_000
/** Conversations filled in one go, at most */
const MAX_THREADS = 8

type Header = { name?: string | null; value?: string | null }
type FeedRow = { id: string; gmail_message_id: string | null; direction: string | null; created_at: string }

const header = (headers: Header[] | undefined, name: string) => headers?.find(h => h.name?.toLowerCase() === name.toLowerCase())?.value ?? ''
const own = (from: string) => from.toLowerCase().includes(`@${OWN_DOMAIN}`)

export type FillDeps = {
  gmail?: Pick<ReturnType<typeof getGmailClient>, 'users'>
  record?: (db: SupabaseClient, tenantId: string, gmailId: string, sent: boolean) => Promise<void>
}

/** Records one message as the webhook would have */
async function recordOne(db: SupabaseClient, tenantId: string, gmailId: string, sent: boolean): Promise<void> {
  const msg = await extractMessageParts(await getFullMessage(gmailId))
  if (sent) await recordSentMessage({ db, tenantId, msg, ownDomain: OWN_DOMAIN })
  else await recordInboxMessage(db, tenantId, gmailId, msg)
}

/**
 * Records the messages of one conversation that aren't on the feed yet.
 * Returns how many were added. Never throws.
 */
export async function fillThread(db: SupabaseClient, tenantId: string, threadId: string, deps: FillDeps = {}): Promise<number> {
  try {
    const gmail = deps.gmail ?? getGmailClient()
    const thread = (await gmail.users.threads.get({ userId: 'me', id: threadId, format: 'metadata', metadataHeaders: ['Message-ID', 'From'] })).data
    const { data } = await db.from('communications').select('id, gmail_message_id, direction, created_at')
      .eq('tenant_id', tenantId).eq('thread_id', threadId).eq('type', 'email')
    const feed = (data as FeedRow[] | null) ?? []
    const known = new Set(feed.map(r => r.gmail_message_id).filter(Boolean))
    const unclaimed = feed.filter(r => !r.gmail_message_id)
    let added = 0
    for (const m of thread.messages ?? []) {
      const labels = m.labelIds ?? []
      if (!m.id || labels.some(l => l === 'DRAFT' || l === 'SPAM' || l === 'TRASH')) continue
      const rfcId = header(m.payload?.headers as Header[] | undefined, 'Message-ID')
      if (rfcId && known.has(rfcId)) continue
      const sent = labels.includes('SENT') || own(header(m.payload?.headers as Header[] | undefined, 'From'))
      const at = Number(m.internalDate ?? 0)
      // An app-sent or parsed email already here without its Message-ID: the same one — claim it
      const twin = unclaimed.find(r => (r.direction === 'outbound') === sent && Math.abs(Date.parse(r.created_at) - at) <= SAME_EMAIL_MS)
      if (twin) {
        unclaimed.splice(unclaimed.indexOf(twin), 1)
        if (rfcId) await db.from('communications').update({ gmail_message_id: rfcId }).eq('id', twin.id)
        continue
      }
      await (deps.record ?? recordOne)(db, tenantId, m.id, sent)
      // The webhook won't take it again
      await db.from('processed_gmail_messages').upsert({ message_id: m.id, processed_at: new Date().toISOString() }, { onConflict: 'message_id', ignoreDuplicates: true })
      added++
    }
    return added
  } catch (err) {
    await logError('fill-thread', err, { tenantId, detail: { threadId } })
    return 0
  }
}

/**
 * Fills the job's conversations that have more messages in Gmail than on the
 * feed (from the mailbox mirror, so nothing is asked of Gmail when they
 * match). The job's planner calls it before it reads the job, so it always
 * works from every email. Returns how many were added. Never throws.
 */
export async function fillJobThreads(db: SupabaseClient, tenantId: string, jobId: string, deps: FillDeps = {}): Promise<number> {
  try {
    const { data: threads } = await db.from('mail_threads').select('gmail_thread_id, message_count')
      .eq('tenant_id', tenantId).eq('job_id', jobId)
    const rows = ((threads as { gmail_thread_id: string; message_count: number | null }[] | null) ?? []).filter(t => t.gmail_thread_id && (t.message_count ?? 0) > 0)
    if (!rows.length) return 0
    const { data: feed } = await db.from('communications').select('thread_id')
      .eq('tenant_id', tenantId).eq('type', 'email').in('thread_id', rows.map(t => t.gmail_thread_id))
    const onFeed = new Map<string, number>()
    for (const r of (feed as { thread_id: string }[] | null) ?? []) onFeed.set(r.thread_id, (onFeed.get(r.thread_id) ?? 0) + 1)
    const short = rows.filter(t => (onFeed.get(t.gmail_thread_id) ?? 0) < (t.message_count ?? 0)).slice(0, MAX_THREADS)
    let added = 0
    for (const t of short) added += await fillThread(db, tenantId, t.gmail_thread_id, deps)
    return added
  } catch (err) {
    await logError('fill-thread', err, { tenantId, detail: { jobId } })
    return 0
  }
}
