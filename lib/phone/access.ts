import { NextResponse } from 'next/server'
import { permissionLevel } from '@/lib/permissions/resolve'

/**
 * May this person open the phone app (read texts and calls)? Anyone who may
 * send texts or make calls — at any level but "not allowed". For API routes:
 * null, or the 403 to return.
 */
export async function phoneAccessDenied(tenantId: string, userId: string): Promise<NextResponse | null> {
  const [texts, calls] = await Promise.all([permissionLevel(tenantId, userId, 'send.texts'), permissionLevel(tenantId, userId, 'phone.calls')])
  if (texts !== 'blocked' || calls !== 'blocked') return null
  return NextResponse.json({ error: 'You don’t have access to the business phone.' }, { status: 403 })
}
