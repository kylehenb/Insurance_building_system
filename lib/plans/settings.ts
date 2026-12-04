import type { SupabaseClient } from '@supabase/supabase-js'

// Job plans' switches (automation_config, per company). Off until turned on:
// with them off, every email gets its own action card as before (§23.11).

/** 'on' turns job plans on for the company */
export const PLANS_KEY = 'job_plans'
/** The AI requests the planner may make in a Perth day (each plan is one to a few) */
export const DAILY_LIMIT_KEY = 'job_plan_daily_limit'
/** How far a job may slip, in days, before the insurer is told */
export const INSURER_SLIP_KEY = 'plan_insurer_slip_days'

export const DEFAULT_DAILY_LIMIT = 200
export const DEFAULT_INSURER_SLIP_DAYS = 7

async function setting(db: SupabaseClient, tenantId: string, key: string): Promise<string | null> {
  const { data } = await db.from('automation_config').select('value').eq('tenant_id', tenantId).eq('key', key).maybeSingle()
  return (data as { value: string | null } | null)?.value ?? null
}

const count = (v: string | null, fallback: number) => {
  const n = Number(v)
  return v !== null && v.trim() !== '' && Number.isFinite(n) && n >= 0 ? Math.round(n) : fallback
}

/** Whether the company has job plans on */
export async function plansOn(db: SupabaseClient, tenantId: string): Promise<boolean> {
  return (await setting(db, tenantId, PLANS_KEY))?.trim().toLowerCase() === 'on'
}

/** The companies with job plans on */
export async function plansTenants(db: SupabaseClient): Promise<string[]> {
  const { data } = await db.from('automation_config').select('tenant_id, value').eq('key', PLANS_KEY)
  return ((data as { tenant_id: string; value: string | null }[] | null) ?? [])
    .filter(r => r.value?.trim().toLowerCase() === 'on').map(r => r.tenant_id)
}

export type PlanSettings = { dailyLimit: number; insurerSlipDays: number }

export async function planSettings(db: SupabaseClient, tenantId: string): Promise<PlanSettings> {
  const [limit, slip] = await Promise.all([setting(db, tenantId, DAILY_LIMIT_KEY), setting(db, tenantId, INSURER_SLIP_KEY)])
  return { dailyLimit: count(limit, DEFAULT_DAILY_LIMIT), insurerSlipDays: count(slip, DEFAULT_INSURER_SLIP_DAYS) }
}

export type PlanSwitches = { enabled: boolean; dailyLimit: number; insurerSlipDays: number }

/** Turns job plans on or off for a company, with its daily cap and insurer slip (settings.edit) */
export async function setPlanSettings(db: SupabaseClient, tenantId: string, s: Partial<PlanSwitches>): Promise<void> {
  const rows: { tenant_id: string; key: string; value: string }[] = []
  if (s.enabled !== undefined) rows.push({ tenant_id: tenantId, key: PLANS_KEY, value: s.enabled ? 'on' : 'off' })
  if (s.dailyLimit !== undefined) rows.push({ tenant_id: tenantId, key: DAILY_LIMIT_KEY, value: String(Math.max(0, Math.round(s.dailyLimit))) })
  if (s.insurerSlipDays !== undefined) rows.push({ tenant_id: tenantId, key: INSURER_SLIP_KEY, value: String(Math.max(0, Math.round(s.insurerSlipDays))) })
  if (!rows.length) return
  const { error } = await db.from('automation_config').upsert(rows, { onConflict: 'tenant_id,key' })
  if (error) throw new Error(`Job plan settings not saved: ${error.message}`)
}
