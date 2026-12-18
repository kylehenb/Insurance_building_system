import { NextRequest, NextResponse } from 'next/server'
import { cardAccess, isUuid } from '@/lib/actions/access'
import { CardError, withContext } from '@/lib/actions/cards'
import { tellCard } from '@/lib/actions/tell'
import { MAX_SAID } from '@/lib/learning/debrief'
import { mailDb } from '@/lib/mail/sync'
import { permissionLevel } from '@/lib/permissions/resolve'

export const maxDuration = 300

type Params = { params: Promise<{ id: string }> }

// POST /api/actions/[id]/tell { said, step_id? } — Tell IRC on a card (tech
// spec §24.8): the card's one box, whatever the office says in plain words.
// News goes on the job as a note (jobs.notes), the card is closed when it's
// dealt with, one step or the card is changed where that's asked for, and
// it is always taught from.
// step_id: the step it was opened from (Change on a step). Returns the card
// as it is now (when it changed), the takeaways, and a note when a change
// asked for couldn't be made. Needs actions.review, like the buttons it replaces.
// A job's card is redone by its planner, which reads the whole job: allow a few minutes.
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
    // News in what was said goes on the job as a note: only for those who may add job notes
    const mayNote = (await permissionLevel(access.tenantId, access.userId, 'jobs.notes')) === 'allowed'
    const out = await tellCard(db, access.tenantId, access.userId, id, said, { stepId: isUuid(body?.step_id) ? body.step_id : null, mayNote })
    const card = out.card ? (await withContext(db, access.tenantId, [out.card]))[0] : null
    return NextResponse.json({ change: out.change, step: out.step, card, takeaways: out.takeaways, note: out.note, noted: out.noted })
  } catch (err) {
    if (err instanceof CardError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}
