import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { mailDb } from '@/lib/mail/sync'
import { listStatements } from '@/lib/bills/statements'

// Supplier and trade statements checked against the bills (tech spec
// §28.11): GET ?status=to_review|reviewed|all (default to_review).

export async function GET(req: NextRequest) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.approve')
  if (denied) return denied
  const asked = req.nextUrl.searchParams.get('status')
  const status = asked === 'reviewed' || asked === 'all' ? asked : 'to_review'
  return NextResponse.json({ statements: await listStatements(mailDb(), me.tenantId, { status }) })
}
