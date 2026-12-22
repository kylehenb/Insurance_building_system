import { NextResponse } from 'next/server'
import { BusinessError } from '@/lib/directory/businesses'

// What the /api/directory routes share

/** The request's { values, allowDuplicate }, or null when it isn't one */
export async function readValues(req: Request): Promise<{ values: Record<string, unknown>; allowDuplicate: boolean } | null> {
  const body = await req.json().catch(() => null) as { values?: unknown; allowDuplicate?: unknown } | null
  if (!body?.values || typeof body.values !== 'object' || Array.isArray(body.values)) return null
  return { values: body.values as Record<string, unknown>, allowDuplicate: body.allowDuplicate === true }
}

export function businessFailure(err: unknown): NextResponse {
  if (err instanceof BusinessError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
  console.error('[directory] failed:', err)
  return NextResponse.json({ error: 'Something went wrong. Check the list before trying again.' }, { status: 500 })
}
