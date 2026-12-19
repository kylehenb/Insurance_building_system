import { randomUUID } from 'node:crypto'
import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { mailDb } from '@/lib/mail/sync'
import { intakeBillsFromEmail } from '@/lib/bills/intake'
import { attachmentKind } from '@/lib/attachments/read'

// Add an invoice by hand (a PDF or photo that didn't come by email, or one
// that was missed): stored, read, matched and checked like an emailed one.

export const maxDuration = 120

const MAX_BYTES = 14 * 1024 * 1024

export async function POST(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  const form = await req.formData()
  const file = form.get('file')
  if (!(file instanceof File)) return NextResponse.json({ error: 'Choose a PDF or photo of the invoice.' }, { status: 400 })
  const kind = attachmentKind({ filename: file.name, mimeType: file.type })
  if (kind !== 'pdf' && kind !== 'image') return NextResponse.json({ error: 'Only a PDF or a photo can be read.' }, { status: 400 })
  if (file.size > MAX_BYTES) return NextResponse.json({ error: 'That file is over 14 MB.' }, { status: 400 })

  const db = mailDb()
  const bytes = Buffer.from(await file.arrayBuffer())
  const safe = file.name.replace(/\s+/g, '_').replace(/[^a-zA-Z0-9._-]/g, '_')
  const storagePath = `tenants/${me.tenantId}/bills/${randomUUID()}-${safe}`
  const { error: upErr } = await db.storage.from('job-files').upload(storagePath, bytes, { contentType: file.type || 'application/pdf' })
  if (upErr) return NextResponse.json({ error: `The file couldn't be stored: ${upErr.message}` }, { status: 500 })

  const result = await intakeBillsFromEmail(db, me.tenantId,
    { communicationId: null, gmailMessageId: null, receivedAt: new Date().toISOString(), subject: `Invoice added by hand: ${file.name}`, fromEmail: '', fromName: null, bodyText: '' },
    [{ filename: file.name, mimeType: file.type || 'application/pdf', data: bytes.toString('base64'), storagePath }],
    null, { force: true })
  if (!result.billIds.length) {
    return NextResponse.json({ error: result.skipped[0]?.reason === 'already saved' ? 'That file is already on the list.' : 'It couldn\'t be added — try again.' }, { status: 422 })
  }
  return NextResponse.json({ billId: result.billIds[0] })
}
