import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { businessName, createBusiness, isBusinessKind } from '@/lib/directory/businesses'
import { businessFailure, readValues } from '@/lib/directory/http'

// POST /api/directory/[kind] { values, allowDuplicate? } — the Trades and
// Clients pages' Add (kind: trade or client), the same code as the voice tool
// add_business. Permission jobs.edit. A likely duplicate answers 409 with
// code 'duplicate'; send it again with allowDuplicate to add it anyway.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest, { params }: { params: Promise<{ kind: string }> }): Promise<NextResponse> {
  const { kind } = await params
  if (!isBusinessKind(kind)) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const user = await sessionUser()
  if (!user) return unauthorized()
  const denied = await permissionDenied(user.tenantId, user.userId, 'jobs.edit')
  if (denied) return denied
  const body = await readValues(req)
  if (!body) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  const db = mailDb()
  try {
    const row = await createBusiness(db, user.tenantId, kind, body.values, { allowDuplicate: body.allowDuplicate })
    await recordOperation({
      tenantId: user.tenantId, userId: user.userId, action: 'jobs.edit', operation: 'business.save',
      payload: { kind, id: row.id, name: businessName(kind, row), values: body.values, added: true }, event: 'add_business', facts: { kind, business_id: row.id }, service: db as never,
    })
    return NextResponse.json({ row })
  } catch (err) {
    return businessFailure(err)
  }
}
