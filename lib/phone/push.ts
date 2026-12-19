import webpush from 'web-push'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { permissionLevel } from '@/lib/permissions/resolve'
import type { PermissionKey } from '@/lib/permissions/catalogue'
import { logError } from '@/lib/health/errors'

// Notifications on people's phones (Web Push): an incoming text, a call,
// a voicemail. The Phone tab (/m/phone, public/phone-sw.js) asks for them
// and shows them; this sends them to every device of everyone who may use
// the phone. A device that's gone (410/404) is forgotten.
//
// Env: NEXT_PUBLIC_VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT
// (mailto: of the office). Make a pair with `npx web-push generate-vapid-keys`.

type Db = SupabaseClient<Database>

export interface PushMessage {
  title: string
  body: string
  /** Opened when the notification is tapped */
  url: string
  /** Same tag replaces the earlier notification (one per conversation) */
  tag?: string
  /** Rings louder on iOS: calls */
  urgent?: boolean
}

export function pushConfigured(): boolean {
  return !!(process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY)
}

let ready = false
function setup(): boolean {
  if (ready) return true
  if (!pushConfigured()) return false
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || 'mailto:office@insurancerepairco.com.au',
    process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY!,
    process.env.VAPID_PRIVATE_KEY!,
  )
  ready = true
  return true
}

/** Saves (or refreshes) a device's subscription for a person */
export async function saveSubscription(db: Db, p: { tenantId: string; userId: string; endpoint: string; p256dh: string; auth: string; userAgent?: string | null }): Promise<void> {
  const { error } = await db.from('push_subscriptions').upsert({
    tenant_id: p.tenantId, user_id: p.userId, endpoint: p.endpoint, p256dh: p.p256dh, auth: p.auth,
    user_agent: p.userAgent?.slice(0, 300) ?? null, last_ok_at: new Date().toISOString(),
  }, { onConflict: 'endpoint' })
  if (error) throw error
}

export async function removeSubscription(db: Db, tenantId: string, userId: string, endpoint: string): Promise<void> {
  await db.from('push_subscriptions').delete().eq('tenant_id', tenantId).eq('user_id', userId).eq('endpoint', endpoint)
}

/**
 * Notifies everyone in the tenant who may use `action` on the phone (not
 * "not allowed"), on every device they turned notifications on for. Never
 * throws: a notification that can't go is logged, not a failed text.
 */
export async function notifyPhoneUsers(db: Db, tenantId: string, action: PermissionKey, msg: PushMessage, onlyUserId?: string): Promise<number> {
  if (!setup()) return 0
  let q = db.from('push_subscriptions').select('id, user_id, endpoint, p256dh, auth').eq('tenant_id', tenantId)
  if (onlyUserId) q = q.eq('user_id', onlyUserId)
  const { data: subs } = await q
  if (!subs?.length) return 0
  const allowed = new Map<string, boolean>()
  for (const uid of new Set(subs.map(s => s.user_id))) {
    allowed.set(uid, (await permissionLevel(tenantId, uid, action, db).catch(() => 'blocked')) !== 'blocked')
  }
  const payload = JSON.stringify(msg)
  let sent = 0
  await Promise.all(subs.filter(s => allowed.get(s.user_id)).map(async s => {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        payload,
        { TTL: msg.urgent ? 60 : 24 * 3600, urgency: msg.urgent ? 'high' : 'normal', topic: msg.tag?.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined },
      )
      sent++
      await db.from('push_subscriptions').update({ last_ok_at: new Date().toISOString() }).eq('id', s.id)
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode
      if (status === 404 || status === 410) {
        await db.from('push_subscriptions').delete().eq('id', s.id)
      } else {
        await logError('phone-push', err, { tenantId, detail: { status } })
      }
    }
  }))
  return sent
}

/** How many devices a person has notifications on for (none if the table isn't there yet) */
export async function deviceCount(db: Db, tenantId: string, userId: string): Promise<number> {
  const { count } = await db.from('push_subscriptions').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('user_id', userId)
  return count ?? 0
}
