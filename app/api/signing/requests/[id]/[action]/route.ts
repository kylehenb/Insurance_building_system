import { NextRequest, NextResponse } from 'next/server'
import { isUuid, signingActorFromSession, signingErrorResponse, unauthorized } from '@/lib/signing/http'
import { isSigningAction, runSigningAction, type SigningActionBody } from '@/lib/signing/actions'
import { permissionGate } from '@/lib/permissions/http'
import { recordOperation } from '@/lib/activity/log'

// POST /api/signing/requests/[id]/send          send a draft
// POST /api/signing/requests/[id]/resend        email a fresh link (old link stops working; excess invoice re-attached)
// POST /api/signing/requests/[id]/revoke        { reason? } stop the link working
// POST /api/signing/requests/[id]/confirm-stage record the sign-off and move the job on
// POST /api/signing/requests/[id]/reminders     { enabled } automatic reminders on/off
// Named as by voice or from a card where there's a matching tool
const SIGNING_EVENTS: Record<string, string> = {
  send: 'send_for_signature', resend: 'resend_signing_request', revoke: 'signing.revoke',
  'confirm-stage': 'signing.confirm', reminders: 'signing.reminders',
}

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 60

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string; action: string }> }) {
  const { id, action } = await params
  if (!isUuid(id)) return NextResponse.json({ error: 'Signing request not found' }, { status: 404 })
  if (!isSigningAction(action)) return NextResponse.json({ error: 'Unknown action' }, { status: 404 })
  const actor = await signingActorFromSession()
  if (!actor) return unauthorized()
  const body = await req.json().catch(() => ({})) as SigningActionBody
  const permission = action === 'confirm-stage' ? 'jobs.change_stage' : 'send.signing'
  const approval = { operation: 'signing.action', payload: { requestId: id, action, body: { reason: body.reason, enabled: body.enabled } } } as const
  const gated = await permissionGate(actor.tenantId, actor.userId, permission, approval)
  if (gated) return gated
  try {
    const result = await runSigningAction(actor, id, action, body)
    await recordOperation({ tenantId: actor.tenantId, userId: actor.userId, action: permission, ...approval, event: SIGNING_EVENTS[action], facts: { signing_request_id: id } })
    return NextResponse.json(result)
  } catch (err) {
    return signingErrorResponse(err, action.replace('-', ' '))
  }
}
