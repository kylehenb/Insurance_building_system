import { NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { KIND_LABELS, stepKinds } from '@/lib/actions/auto-confirm'
import { automationBoard } from '@/lib/learning/board'
import { createServiceClient } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

// GET /api/learning/board — the automation board (tech spec §24.12): the
// share of the work IRC did by itself week by week, where each kind of
// decision stands on its way to running by itself, and what went wrong
// lately. Read-only; anyone signed in, like "What the AI has learned".
export async function GET(): Promise<NextResponse> {
  const me = await sessionUser()
  if (!me) return unauthorized()
  try {
    const [board, steps] = await Promise.all([automationBoard(createServiceClient(), me.tenantId), stepKinds()])
    const labels: Record<string, string> = { ...KIND_LABELS, ...Object.fromEntries(steps.map(k => [k.kind, k.label])) }
    return NextResponse.json({ ...board, labels })
  } catch (err) {
    console.error('[learning] board failed:', err)
    return NextResponse.json({ error: 'Could not load the automation board' }, { status: 500 })
  }
}
