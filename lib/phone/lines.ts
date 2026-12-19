import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { toE164 } from '@/lib/phone/numbers'

// The office's business number(s) (table phone_lines) and the base URL
// Twilio calls back on.

type Db = SupabaseClient<Database>

export type PhoneLine = Database['public']['Tables']['phone_lines']['Row']

const DEFAULT_APP_URL = 'https://insurance-building-system.vercel.app'

/** Where Twilio reaches the app — the same URL its signature is worked out on */
export function appBaseUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL?.trim() || DEFAULT_APP_URL).replace(/\/+$/, '')
}

export function webhookUrl(path: string, query?: Record<string, string>): string {
  const q = query ? `?${new URLSearchParams(query).toString()}` : ''
  return `${appBaseUrl()}/api/webhooks/twilio/${path}${q}`
}

/** The tenant's business number (the first active one) */
export async function getLine(db: Db, tenantId: string): Promise<PhoneLine | null> {
  const { data } = await db.from('phone_lines').select('*').eq('tenant_id', tenantId).eq('active', true).order('created_at').limit(1)
  return data?.[0] ?? null
}

/** Whose number did Twilio call or text? (webhooks: the To number) */
export async function lineForNumber(db: Db, number: string | null | undefined): Promise<PhoneLine | null> {
  const e164 = toE164(number)
  if (!e164) return null
  const { data } = await db.from('phone_lines').select('*').eq('number', e164).eq('active', true).maybeSingle()
  return data ?? null
}

/** A person's own mobile (users.phone) — where their calls ring */
export async function userMobile(db: Db, tenantId: string, userId: string): Promise<string | null> {
  const { data } = await db.from('users').select('phone').eq('tenant_id', tenantId).eq('id', userId).maybeSingle()
  return toE164(data?.phone)
}

/** The phones an incoming call rings: the line's people's own mobiles */
export async function ringNumbers(db: Db, line: PhoneLine): Promise<string[]> {
  if (!line.ring_user_ids.length) return []
  const { data } = await db.from('users').select('phone').eq('tenant_id', line.tenant_id).in('id', line.ring_user_ids)
  const out = (data ?? []).map(u => toE164(u.phone)).filter((p): p is string => !!p && p !== line.number)
  return [...new Set(out)]
}
