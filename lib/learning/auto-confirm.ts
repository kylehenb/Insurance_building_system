import type { SupabaseClient } from '@supabase/supabase-js'
import { DECISION_OUTCOMES } from './events'
import { BAR, clearsBar, riskOf, type Risk } from './autonomy'

// Auto-confirm (tech spec §24.7): a kind of proposal (an action card's
// category, or a kind of step) can be set to run without a person
// confirming it. It's off until someone turns it on. Once a kind has cleared
// the bar for its risk (lib/learning/autonomy.ts: 10 untouched in a row for
// an internal step, 19 of the last 20 for one to a trade, 39 of the last 40
// for insurers, homeowners and money), the office is asked whether to turn
// it on (a banner); "Not now" asks again 30 days later if it's still that
// good. Undoing something it did turns it straight back off (lib/actions/undo-auto.ts).

export const AUTO_CONFIRM = { askAgainDays: 30 } as const

/** Only these features have a switch that anything reads: the others already act by themselves (to-dos, bookings, chases) and learn from undos and skips */
export const SWITCH_FEATURES = new Set(['action_card', 'action_step'])

export type Readiness = {
  decided: number
  accepted: number
  pct: number | null
  ready: boolean
  /** How much is at stake, and so how many recent decisions are looked at */
  risk: Risk
  needed: number
}

export type AutoConfirmState = {
  feature: string
  kind: string
  enabled: boolean
  changed_by: string | null
  changed_at: string | null
  /** The office is being asked whether to turn it on */
  suggested: boolean
  readiness: Readiness
  /** Why it was last turned off by itself (an undo), if it was */
  off_reason: string | null
}

type Row = {
  tenant_id: string; feature: string; kind: string; enabled: boolean; changed_by: string | null; changed_at: string | null
  suggested_at: string | null; dismissed_at: string | null; off_reason?: string | null
}

const COLUMNS = 'tenant_id, feature, kind, enabled, changed_by, changed_at, suggested_at, dismissed_at, off_reason'

/** A suggestion is waiting when it was made after the last "Not now" */
const waiting = (r: Row | undefined) => !!r && !r.enabled && !!r.suggested_at && (!r.dismissed_at || r.dismissed_at < r.suggested_at)

/** How the recent decisions on this kind went, against the bar for its risk (instructions, observed actions, misses and auto runs aren't decisions) */
export async function readiness(db: SupabaseClient, tenantId: string, feature: string, kind: string): Promise<Readiness> {
  const risk = riskOf(feature, kind)
  const needed = BAR[risk].last
  const { data } = await db.from('learning_events').select('outcome')
    .eq('tenant_id', tenantId).eq('feature', feature).eq('kind', kind).in('outcome', DECISION_OUTCOMES)
    .order('created_at', { ascending: false }).limit(needed)
  const rows = (data ?? []) as { outcome: string }[]
  const accepted = rows.filter(r => r.outcome === 'accepted').length
  const pct = rows.length ? Math.round((accepted / rows.length) * 100) : null
  return { decided: rows.length, accepted, pct, ready: clearsBar(risk, accepted, rows.length), risk, needed }
}

async function rows(db: SupabaseClient, tenantId: string, feature?: string): Promise<Row[]> {
  let q = db.from('learning_auto_confirm').select(COLUMNS).eq('tenant_id', tenantId)
  if (feature) q = q.eq('feature', feature)
  const { data } = await q
  return (data ?? []) as Row[]
}

async function save(db: SupabaseClient, existing: Row | undefined, row: Partial<Row> & Pick<Row, 'tenant_id' | 'feature' | 'kind'>): Promise<void> {
  const { error } = existing
    ? await db.from('learning_auto_confirm').update(row).eq('tenant_id', row.tenant_id).eq('feature', row.feature).eq('kind', row.kind)
    : await db.from('learning_auto_confirm').insert({ enabled: false, ...row })
  if (error) throw new Error(error.message)
}

/** Each kind's switch, readiness and whether the office is being asked */
export async function autoConfirmState(db: SupabaseClient, tenantId: string, feature: string, kinds: string[]): Promise<AutoConfirmState[]> {
  const saved = await rows(db, tenantId, feature)
  return Promise.all(kinds.map(async kind => {
    const r = saved.find(x => x.kind === kind)
    return {
      feature, kind,
      enabled: !!r?.enabled, changed_by: r?.changed_by ?? null, changed_at: r?.changed_at ?? null,
      suggested: waiting(r),
      readiness: await readiness(db, tenantId, feature, kind),
      off_reason: r && !r.enabled ? r.off_reason ?? null : null,
    }
  }))
}

/** Who auto-confirmed proposals of this kind run as, when it's on; null when off. Never throws */
export async function autoConfirmFor(db: SupabaseClient, tenantId: string, feature: string, kind: string): Promise<{ userId: string } | null> {
  try {
    const { data } = await db.from('learning_auto_confirm').select('enabled, changed_by')
      .eq('tenant_id', tenantId).eq('feature', feature).eq('kind', kind).maybeSingle()
    const r = data as { enabled: boolean; changed_by: string | null } | null
    return r?.enabled && r.changed_by ? { userId: r.changed_by } : null
  } catch (err) {
    console.error(`[learning] auto-confirm for ${feature}/${kind} not read:`, err)
    return null
  }
}

/** Turns auto-confirm on or off for a kind; it then runs as this person */
export async function setAutoConfirm(db: SupabaseClient, tenantId: string, feature: string, kind: string, enabled: boolean, userId: string): Promise<void> {
  const existing = (await rows(db, tenantId, feature)).find(r => r.kind === kind)
  await save(db, existing, { tenant_id: tenantId, feature, kind, enabled, changed_by: userId, changed_at: new Date().toISOString(), off_reason: null })
}

/**
 * Turns a kind off by itself because something it ran was undone, saying
 * why. Its record already has the undo counted against it, so it isn't
 * offered again until it has earned it back. Never throws.
 */
export async function switchOff(db: SupabaseClient, tenantId: string, feature: string, kind: string, userId: string | null, reason: string): Promise<boolean> {
  try {
    const existing = (await rows(db, tenantId, feature)).find(r => r.kind === kind)
    if (!existing?.enabled) return false
    await save(db, existing, { tenant_id: tenantId, feature, kind, enabled: false, changed_by: userId ?? existing.changed_by, changed_at: new Date().toISOString(), suggested_at: null, off_reason: reason.slice(0, 300) })
    return true
  } catch (err) {
    console.error(`[learning] auto-confirm for ${feature}/${kind} not switched off:`, err)
    return false
  }
}

/** "Not now": stop asking until it's been good for another 30 days */
export async function dismissAutoConfirm(db: SupabaseClient, tenantId: string, feature: string, kind: string, now = new Date()): Promise<void> {
  const existing = (await rows(db, tenantId, feature)).find(r => r.kind === kind)
  await save(db, existing, { tenant_id: tenantId, feature, kind, dismissed_at: now.toISOString() })
}

/**
 * Asks about kinds that have become ready (and stops asking about ones that
 * no longer are). Run by the nightly review and when the page loads. Returns
 * the kinds newly asked about.
 */
export async function refreshAutoConfirmSuggestions(db: SupabaseClient, tenantId: string, feature: string, kinds: string[], now = new Date()): Promise<string[]> {
  const saved = await rows(db, tenantId, feature)
  // A feature with no switch is never offered one (and an old offer is taken back)
  if (!SWITCH_FEATURES.has(feature)) {
    for (const r of saved.filter(waiting)) await save(db, r, { tenant_id: tenantId, feature, kind: r.kind, suggested_at: null })
    return []
  }
  const asked: string[] = []
  for (const kind of kinds) {
    const r = saved.find(x => x.kind === kind)
    if (r?.enabled) continue
    const { ready } = await readiness(db, tenantId, feature, kind)
    if (!ready) {
      if (waiting(r)) await save(db, r, { tenant_id: tenantId, feature, kind, suggested_at: null })
      continue
    }
    if (waiting(r)) continue
    const lastNo = r?.dismissed_at ? new Date(r.dismissed_at).getTime() : 0
    if (lastNo && now.getTime() - lastNo < AUTO_CONFIRM.askAgainDays * 86_400_000) continue
    await save(db, r, { tenant_id: tenantId, feature, kind, suggested_at: now.toISOString() })
    asked.push(kind)
  }
  return asked
}

/** What the office is being asked about, across features */
export async function pendingAutoConfirm(db: SupabaseClient, tenantId: string): Promise<{ feature: string; kind: string; readiness: Readiness }[]> {
  const out: { feature: string; kind: string; readiness: Readiness }[] = []
  for (const r of (await rows(db, tenantId)).filter(r => waiting(r) && SWITCH_FEATURES.has(r.feature))) {
    out.push({ feature: r.feature, kind: r.kind, readiness: await readiness(db, tenantId, r.feature, r.kind) })
  }
  return out
}
