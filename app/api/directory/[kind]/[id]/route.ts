import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { businessName, deleteBusiness, isBusinessKind, updateBusiness } from '@/lib/directory/businesses'
import { businessFailure, readValues } from '@/lib/directory/http'

// PATCH  /api/directory/[kind]/[id] { values } — the Trades and Clients pages'
//        edits, the same code as update_business. Permission jobs.edit.
// DELETE /api/directory/[kind]/[id] — their Delete, as delete_business.
//        Permission records.delete. One that's on jobs, work orders or
//        invoices answers 409 with why.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Params = { params: Promise<{ kind: string; id: string }> }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const notFound = () => NextResponse.json({ error: 'Not found' }, { status: 404 })

export async function PATCH(req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { kind, id } = await params
  if (!isBusinessKind(kind) || !UUID_RE.test(id)) return notFound()
  const user = await sessionUser()
  if (!user) return unauthorized()
  const denied = await permissionDenied(user.tenantId, user.userId, 'jobs.edit')
  if (denied) return denied
  const body = await readValues(req)
  if (!body) return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  const db = mailDb()
  try {
    const { row, changed, warnings } = await updateBusiness(db, user.tenantId, kind, id, body.values)
    if (changed.length) {
      await recordOperation({
        tenantId: user.tenantId, userId: user.userId, action: 'jobs.edit', operation: 'business.save',
        payload: { kind, id, name: businessName(kind, row), values: body.values, changed: changed.map(c => c.label) },
        event: 'update_business', facts: { kind, business_id: id, changed }, service: db as never,
      })
    }
    return NextResponse.json({ row, changed: changed.map(c => c.label), warnings })
  } catch (err) {
    return businessFailure(err)
  }
}

export async function DELETE(_req: NextRequest, { params }: Params): Promise<NextResponse> {
  const { kind, id } = await params
  if (!isBusinessKind(kind) || !UUID_RE.test(id)) return notFound()
  const user = await sessionUser()
  if (!user) return unauthorized()
  const denied = await permissionDenied(user.tenantId, user.userId, 'records.delete')
  if (denied) return denied
  const db = mailDb()
  try {
    const row = await deleteBusiness(db, user.tenantId, kind, id)
    await recordOperation({
      tenantId: user.tenantId, userId: user.userId, action: 'records.delete', operation: 'business.delete',
      payload: { kind, id, name: businessName(kind, row) }, event: 'delete_business', facts: { kind, deleted: row }, service: db as never,
    })
    return NextResponse.json({ ok: true })
  } catch (err) {
    return businessFailure(err)
  }
}
