import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { getGmailClient } from '@/lib/gmail/client'
import { buildEmailRaw } from '@/lib/email/build-raw'
import { displayPhone } from '@/lib/phone/numbers'
import { appBaseUrl } from '@/lib/phone/lines'

// The backup for a notification that didn't arrive: a text still unread
// after the line's unread_email_minutes is emailed (once) to the office.
// Run by the cron /api/phone/unread-email every 5 minutes.

type Db = SupabaseClient<Database>

const OFFICE_EMAIL = 'office@insurancerepairco.com.au'

export async function emailUnreadTexts(db: Db, now = new Date()): Promise<{ emailed: number; errors: string[] }> {
  const { data: lines } = await db.from('phone_lines').select('tenant_id, unread_email_minutes, unread_email_to').eq('active', true).gt('unread_email_minutes', 0)
  let emailed = 0
  const errors: string[] = []
  for (const line of lines ?? []) {
    const before = new Date(now.getTime() - line.unread_email_minutes * 60_000).toISOString()
    const since = new Date(now.getTime() - 24 * 3600_000).toISOString()
    const { data: texts } = await db.from('communications')
      .select('id, contact_name, contact_detail, content, created_at, job_id')
      .eq('tenant_id', line.tenant_id).eq('type', 'sms').eq('source', 'phone').eq('direction', 'inbound')
      .is('read_at', null).is('unread_emailed_at', null).lt('created_at', before).gt('created_at', since)
      .order('created_at').limit(30)
    if (!texts?.length) continue
    let to = line.unread_email_to?.trim()
    if (!to) {
      const { data: t } = await db.from('tenants').select('contact_email').eq('id', line.tenant_id).maybeSingle()
      to = t?.contact_email?.trim() || OFFICE_EMAIL
    }
    const lines_ = texts.map(t => {
      const who = t.contact_name ? `${t.contact_name} (${displayPhone(t.contact_detail)})` : displayPhone(t.contact_detail)
      const at = new Date(t.created_at ?? now).toLocaleTimeString('en-AU', { timeZone: 'Australia/Perth', hour: 'numeric', minute: '2-digit' })
      return `${at} — ${who}:\n${t.content ?? ''}\n${appBaseUrl()}/m/phone?c=${encodeURIComponent(t.contact_detail ?? '')}\n`
    })
    const subject = texts.length === 1 ? `Unread text from ${texts[0].contact_name || displayPhone(texts[0].contact_detail)}` : `${texts.length} unread texts`
    try {
      await getGmailClient().users.messages.send({
        userId: 'me',
        requestBody: { raw: buildEmailRaw({ from: OFFICE_EMAIL, fromName: 'IRC Phone', to, subject, body: `Not read on the phone yet:\n\n${lines_.join('\n')}` }) },
      })
      await db.from('communications').update({ unread_emailed_at: now.toISOString() }).in('id', texts.map(t => t.id))
      emailed += texts.length
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err))
    }
  }
  return { emailed, errors }
}
