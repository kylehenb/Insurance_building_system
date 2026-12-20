import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { recordOperation } from '@/lib/activity/log'
import { OPERATIONS } from '@/lib/approvals/operations'
import { stageReport } from '@/lib/learning/promote'
import { STAGES, isSituationType, type Stage } from '@/lib/learning/stages'
import { permissionDenied } from '@/lib/permissions/http'
import { permissionLevel } from '@/lib/permissions/resolve'
import { createServiceClient } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

// Watch → try → on its own (tech spec §24.13): each kind of job's stage and
// record, and IRC's offers waiting on the owner (the To do list's banner,
// where offer notifications open). The same functions as list_card_stages
// and decide_card_stage by voice.

// GET — every kind's stage and record, the open offers, and canChange
export async function GET(): Promise<NextResponse> {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const db = createServiceClient()
  try {
    const [stages, level] = await Promise.all([
      stageReport(db as never, me.tenantId),
      permissionLevel(me.tenantId, me.userId, 'settings.edit', db),
    ])
    return NextResponse.json({
      stages,
      offers: stages.filter(s => s.offered).map(s => ({ type: s.type, label: s.label, to: s.offered, text: s.note })),
      canChange: level === 'allowed',
    })
  } catch (err) {
    console.error('[card-stages] read failed:', err)
    return NextResponse.json({ error: 'Could not load what IRC is learning' }, { status: 500 })
  }
}

// POST { kind, accept } answers an offer (Accept / Not yet); { kind, stage }
// sets a stage outright. Permission settings.edit, logged.
export async function POST(req: NextRequest): Promise<NextResponse> {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const body = await req.json().catch(() => ({})) as { kind?: unknown; accept?: unknown; stage?: unknown }
  const kind = typeof body.kind === 'string' ? body.kind : ''
  if (!isSituationType(kind)) return NextResponse.json({ error: 'Unknown kind of job' }, { status: 400 })
  const stage = STAGES.includes(body.stage as Stage) ? body.stage as Stage : undefined
  if (!stage && typeof body.accept !== 'boolean') return NextResponse.json({ error: 'Say yes or not yet, or which stage' }, { status: 400 })
  const denied = await permissionDenied(me.tenantId, me.userId, 'settings.edit')
  if (denied) return denied

  const service = createServiceClient()
  const payload = stage ? { kind, stage } : { kind, accept: body.accept as boolean }
  try {
    const text = await OPERATIONS['card_stage.set'].run(payload, { service, tenantId: me.tenantId, requesterId: me.userId })
    await recordOperation({ tenantId: me.tenantId, userId: me.userId, action: 'settings.edit', operation: 'card_stage.set', payload, service })
    return NextResponse.json({ ok: true, text })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'That couldn’t be changed' }, { status: 400 })
  }
}
