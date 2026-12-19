import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { mailDb } from '@/lib/mail/sync'
import { intakeStatement } from '@/lib/bills/statements'
import { attachmentKind } from '@/lib/attachments/read'

// Add a statement by hand (tech spec §28.11): a supplier's PDF statement that
// didn't come by email — stored, read and checked like an emailed one.

export const maxDuration = 120
const MAX_BYTES = 14 * 1024 * 1024

export async function POST(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  const form = await req.formData()
  const file = form.get('file')
  if (!(file instanceof File)) return NextResponse.json({ error: 'Choose the statement\'s PDF.' }, { status: 400 })
  if (attachmentKind({ filename: file.name, mimeType: file.type }) !== 'pdf') return NextResponse.json({ error: 'Only a PDF statement can be read.' }, { status: 400 })
  if (file.size > MAX_BYTES) return NextResponse.json({ error: 'That file is over 14 MB.' }, { status: 400 })
  const db = mailDb()
  const bytes = Buffer.from(await file.arrayBuffer())
  const storagePath = `tenants/${me.tenantId}/statements/${randomUUID()}-${file.name.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '_')}`
  const { error: upErr } = await db.storage.from('job-files').upload(storagePath, bytes, { contentType: 'application/pdf' })
  if (upErr) return NextResponse.json({ error: `The file couldn't be stored: ${upErr.message}` }, { status: 500 })
  const statement = await intakeStatement(db, me.tenantId, {
    email: { subject: `Statement added by hand: ${file.name}`, fromEmail: '', fromName: null, bodyText: '', communicationId: null, gmailMessageId: null },
    file: { filename: file.name, mimeType: 'application/pdf', data: bytes, storagePath },
  }, { force: true, userId: me.userId })
  if (!statement) return NextResponse.json({ error: 'It couldn\'t be read — try again.' }, { status: 422 })
  return NextResponse.json({ statement })
}
