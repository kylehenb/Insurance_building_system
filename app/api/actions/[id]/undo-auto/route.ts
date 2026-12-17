import { NextRequest, NextResponse } from 'next/server'
import { cardAccess, isUuid } from '@/lib/actions/access'
import { CardError } from '@/lib/actions/cards'
import { undoAutoCard } from '@/lib/actions/undo-auto'
import { mailDb } from '@/lib/mail/sync'

type Params = { params: Promise<{ id: string }> }

// POST /api/actions/[id]/undo-auto { reason? } — a card IRC ran by itself
// shouldn't have run: its held emails still waiting are stopped, it counts
// against its records, and the switches that ran it go off (tech spec §24.7).
// Needs actions.review (cardAccess); logged in the who-did-what log.
export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const access = await cardAccess(true)
  if (access instanceof NextResponse) return access
  const { id } = await params
  if (!isUuid(id)) return NextResponse.json({ error: 'Invalid card' }, { status: 400 })
  const body = await req.json().catch(() => null) as { reason?: unknown } | null
  const reason = typeof body?.reason === 'string' ? body.reason : null
  try {
    const result = await undoAutoCard(mailDb(), access.tenantId, access.userId, id, reason)
    return NextResponse.json(result)
  } catch (err) {
    if (err instanceof CardError) return NextResponse.json({ error: err.message }, { status: err.status })
    console.error('[action-cards] undo failed:', err)
    return NextResponse.json({ error: 'Could not undo the card' }, { status: 500 })
  }
}
