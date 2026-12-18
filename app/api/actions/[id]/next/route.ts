import { NextRequest, NextResponse } from 'next/server'
import { cardAccess, isUuid } from '@/lib/actions/access'
import { getCard, withContext } from '@/lib/actions/cards'
import { mailDb } from '@/lib/mail/sync'
import { nextAfterCard } from '@/lib/plans/run'

// The job's planner reads the whole job: allow a few minutes
export const maxDuration = 300

type Params = { params: Promise<{ id: string }> }

// POST /api/actions/[id]/next { how: 'done' | 'cleared', reason? } — what's
// next on the card's job, straight after Do or Clear (tech spec §26): the job
// is looked at again — the "Then:" steps said yes to are prepared — and its
// card as it now stands comes back (null: nothing needs the office, or job
// cards are off or the card isn't on a job). Needs actions.review, as Do and
// Clear do; it only proposes, nothing is sent.
export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const access = await cardAccess(true)
  if (access instanceof NextResponse) return access
  const { id } = await params
  if (!isUuid(id)) return NextResponse.json({ error: 'Invalid card' }, { status: 400 })
  const body = await req.json().catch(() => null) as { how?: unknown; reason?: unknown } | null
  const how = body?.how === 'cleared' ? 'cleared' : 'done'
  const reason = typeof body?.reason === 'string' ? body.reason.slice(0, 60) : null
  const db = mailDb()
  const card = await getCard(db, access.tenantId, id)
  if (!card) return NextResponse.json({ error: 'Card not found' }, { status: 404 })
  if (!card.job_id) return NextResponse.json({ card: null, planned: false })
  const out = await nextAfterCard(db, access.tenantId, card, how, { reason })
  if (!out) return NextResponse.json({ card: null, planned: false })
  const next = out.card ? await getCard(db, access.tenantId, out.card.id) : null
  return NextResponse.json({
    card: next ? (await withContext(db, access.tenantId, [next]))[0] : null,
    planned: !out.result.error,
    error: out.result.error ?? null,
  })
}
