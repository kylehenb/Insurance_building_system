import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { getLine, userMobile, webhookUrl } from '@/lib/phone/lines'
import { connectNumber, phoneConfigured, TwilioError } from '@/lib/phone/twilio'
import { deviceCount, pushConfigured } from '@/lib/phone/push'
import { displayPhone } from '@/lib/phone/numbers'
import { logError } from '@/lib/health/errors'

// Getting the business phone going (tech spec §30.7): the checklist the
// Phone tab's Settings shows, and connecting the Twilio number to IRC.
// Everything else is built and waits for these.

type Db = SupabaseClient<Database>

export interface SetupStep { key: string; label: string; done: boolean; hint: string }

export async function setupChecklist(db: Db, tenantId: string, userId: string): Promise<SetupStep[]> {
  const [line, mine, devices] = await Promise.all([
    getLine(db, tenantId).catch(() => null),
    userMobile(db, tenantId, userId).catch(() => null),
    deviceCount(db, tenantId, userId).catch(() => 0),
  ])
  return [
    { key: 'twilio', label: 'Twilio account connected', done: phoneConfigured(), hint: 'Add TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in Vercel → Settings → Environment Variables, then redeploy.' },
    { key: 'number', label: 'Business number saved', done: !!line, hint: 'Buy an Australian mobile number in Twilio, then enter it below under Business number.' },
    { key: 'mobile', label: 'Your mobile saved', done: !!mine, hint: 'Where your calls ring — enter it under Your mobile.' },
    { key: 'push', label: 'Notifications set up on the server', done: pushConfigured(), hint: 'Add NEXT_PUBLIC_VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT in Vercel (make them with npx web-push generate-vapid-keys).' },
    { key: 'device', label: 'Notifications on for this phone', done: devices > 0, hint: 'Add IRC to your Home Screen, open it from there, and turn notifications on.' },
  ]
}

export interface ConnectResult { ok: boolean; message: string }

/** Points the saved business number's texts and calls at IRC, saying plainly what's missing */
export async function connectLine(db: Db, tenantId: string): Promise<ConnectResult> {
  if (!phoneConfigured()) return { ok: false, message: 'The Twilio account details aren’t on the server yet.' }
  const line = await getLine(db, tenantId)
  if (!line) return { ok: false, message: 'Save the business number first.' }
  try {
    const r = await connectNumber(line.number, { sms: webhookUrl('sms'), voice: webhookUrl('voice') })
    if (!r.found) return { ok: false, message: `${displayPhone(line.number)} isn’t on this Twilio account — check the number.` }
    const cant = [!r.canText && 'texts', !r.canCall && 'calls'].filter(Boolean).join(' or ')
    return { ok: true, message: `Connected: texts and calls to ${displayPhone(line.number)} now come to IRC.${cant ? ` Note: this number can’t do ${cant}.` : ''}` }
  } catch (err) {
    if (err instanceof TwilioError) return { ok: false, message: err.message }
    await logError('phone-connect', err, { tenantId })
    return { ok: false, message: 'Couldn’t reach Twilio — try again shortly.' }
  }
}
