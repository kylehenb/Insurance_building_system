import { NextRequest, NextResponse } from 'next/server'
import { cardAccess, isUuid } from '@/lib/actions/access'
import { CardError, withContext } from '@/lib/actions/cards'
import { tellCard } from '@/lib/actions/tell'
import { MAX_SAID } from '@/lib/learning/debrief'
import { mailDb } from '@/lib/mail/sync'

export const maxDuration = 300

type Params = { params: Promise<{ id: string }> }

// POST /api/actions/[id]/tell { said, step_id? } — Tell IRC on a card (tech
// spec §24.8): whatever the office says, in plain words. It changes one step
// or redoes the card where that's asked for, and is always taught from.
// step_id: the step it was opened from (Change on a step). Returns the card
// as it is now (when it changed), the takeaways, and a note when a change
// asked for couldn't be made. Needs actions.review, like the buttons it replaces.
// A job's card is redone by its planner (the bigger model): up to a few minutes.
export async function POST(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const access = await cardAccess(true)
  if (access instanceof NextResponse) return access
  const { id } = await params
  if (!isUuid(id)) return NextResponse.json({ error: 'Invalid card' }, { status: 400 })
  const body = await req.json().catch(() => null) as { said?: unknown; step_id?: unknown } | null
  const said = typeof body?.said === 'string' ? body.said.trim().slice(0, MAX_SAID) : ''
  if (!said) return NextResponse.json({ error: 'Say what to change, or what IRC should learn' }, { status: 400 })
  if (!process.env.ANTHROPIC_API_KEY) return NextResponse.json({ error: 'The AI isn\'t set up (no API key)' }, { status: 503 })
  try {
    const db = mailDb()
    const out = await tellCard(db, access.tenantId, access.userId, id, said, { stepId: isUuid(body?.step_id) ? body.step_id : null })
    const card = out.card ? (await withContext(db, access.tenantId, [out.card]))[0] : null
    return NextResponse.json({ change: out.change, step: out.step, card, takeaways: out.takeaways, note: out.note })
  } catch (err) {
    if (err instanceof CardError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}
