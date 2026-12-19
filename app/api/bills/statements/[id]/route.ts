import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { getStatement, markStatementReviewed, recheckStatement } from '@/lib/bills/statements'

// One statement (tech spec §28.11): GET it with a link to its PDF; POST
// { action: 'reviewed' | 'to_review' | 'recheck' }.

type Params = { params: Promise<{ id: string }> }

export async function GET(_req: NextRequest, { params }: Params) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  const { id } = await params
  const db = mailDb()
  const statement = await getStatement(db, me.tenantId, id)
  if (!statement) return NextResponse.json({ error: 'That statement wasn\'t found.' }, { status: 404 })
  const pdfUrl = statement.pdf_storage_path
    ? (await db.storage.from('job-files').createSignedUrl(statement.pdf_storage_path, 3600)).data?.signedUrl ?? null
    : null
  return NextResponse.json({ statement, pdfUrl })
}

export async function POST(req: NextRequest, { params }: Params) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  const { id } = await params
  const body = await req.json().catch(() => null) as { action?: unknown } | null
  const action = body?.action
  if (action !== 'reviewed' && action !== 'to_review' && action !== 'recheck') return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
  const db = mailDb()
  const statement = action === 'recheck' ? await recheckStatement(db, me.tenantId, id) : await markStatementReviewed(db, { tenantId: me.tenantId, userId: me.userId, id, reviewed: action === 'reviewed' })
  if (!statement) return NextResponse.json({ error: 'That statement wasn\'t found.' }, { status: 404 })
  await recordOperation({ tenantId: me.tenantId, userId: me.userId, action: 'bills.approve', operation: 'statement.act', payload: { id, action }, facts: { statement_id: id, action } })
  return NextResponse.json({ statement })
}
