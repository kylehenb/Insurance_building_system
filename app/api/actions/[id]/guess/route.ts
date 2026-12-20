import { NextResponse } from 'next/server'
import { cardAccess, isUuid } from '@/lib/actions/access'
import { getCard, withContext } from '@/lib/actions/cards'
import { revealGuess } from '@/lib/learning/guesses'
import { mailDb } from '@/lib/mail/sync'

type Params = { params: Promise<{ id: string }> }

// POST /api/actions/[id]/guess — "Show what IRC would do" on a job card IRC is
// still watching (tech spec §24.13): its steps show from now on, and its
// private guess is marked as seen. Reading only, so no permission of its own
// beyond seeing the cards.
export async function POST(_req: Request, { params }: Params): Promise<NextResponse> {
  const access = await cardAccess(false)
  if (access instanceof NextResponse) return access
  const { id } = await params
  if (!isUuid(id)) return NextResponse.json({ error: 'Invalid card' }, { status: 400 })
  const db = mailDb()
  if (!(await revealGuess(db, access.tenantId, id))) return NextResponse.json({ error: 'Not a job card' }, { status: 404 })
  const card = await getCard(db, access.tenantId, id)
  return NextResponse.json({ card: card ? (await withContext(db, access.tenantId, [card]))[0] : null })
}
