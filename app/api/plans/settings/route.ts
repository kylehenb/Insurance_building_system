import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { recordOperation } from '@/lib/activity/log'
import { OPERATIONS } from '@/lib/approvals/operations'
import { permissionDenied } from '@/lib/permissions/http'
import { permissionLevel } from '@/lib/permissions/resolve'
import { planSettings, plansOn, type PlanSwitches } from '@/lib/plans/settings'
import { createServiceClient } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

// Job plans (tech spec §26): GET — on or off, the daily cap, the insurer
// slip, and canChange. POST { enabled?, dailyLimit?, insurerSlipDays? } —
// permission settings.edit, logged.
export async function GET(): Promise<NextResponse> {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const db = createServiceClient()
  const plain = db as unknown as SupabaseClient
  const [enabled, s, level] = await Promise.all([
    plansOn(plain, me.tenantId),
    planSettings(plain, me.tenantId),
    permissionLevel(me.tenantId, me.userId, 'settings.edit', db),
  ])
  return NextResponse.json({ enabled, ...s, canChange: level === 'allowed' })
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const body = await req.json().catch(() => ({})) as Record<string, unknown>
  const payload: Partial<PlanSwitches> = {}
  if (typeof body.enabled === 'boolean') payload.enabled = body.enabled
  for (const k of ['dailyLimit', 'insurerSlipDays'] as const) {
    if (body[k] === undefined) continue
    const n = Number(body[k])
    if (!Number.isFinite(n) || n < 0 || n > 10_000) return NextResponse.json({ error: `${k} must be a number from 0` }, { status: 400 })
    payload[k] = Math.round(n)
  }
  if (!Object.keys(payload).length) return NextResponse.json({ error: 'Nothing to change' }, { status: 400 })
  const denied = await permissionDenied(me.tenantId, me.userId, 'settings.edit')
  if (denied) return denied

  const service = createServiceClient()
  try {
    await OPERATIONS['job_plans.set'].run(payload, { service, tenantId: me.tenantId, requesterId: me.userId })
  } catch (err) {
    console.error('[job-plan] settings not saved:', err)
    return NextResponse.json({ error: 'Could not save job plan settings' }, { status: 500 })
  }
  await recordOperation({ tenantId: me.tenantId, userId: me.userId, action: 'settings.edit', operation: 'job_plans.set', payload, service })
  return NextResponse.json({ ok: true })
}
