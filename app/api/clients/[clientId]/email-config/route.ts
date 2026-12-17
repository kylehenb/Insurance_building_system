import { NextRequest, NextResponse } from 'next/server'
import { createClient as createRawClient } from '@supabase/supabase-js'
import { getUser } from '@/lib/supabase/get-user'

type SenderPattern = {
  type: 'domain' | 'email' | 'display_name'
  value: string
  active: boolean
}

type ClientEmailConfig = {
  id: string
  tenant_id: string
  client_id: string
  sender_patterns: SenderPattern[]
  insurer_hint: string | null
  custom_parsing_notes: string | null
  default_work_order_type: string | null
  active: boolean
  created_at: string
  updated_at: string
}

/**
 * Domain and email rules only. A display-name rule already saved may stay
 * (switched off) so the screen still shows it, but can't be switched on:
 * the order pipeline ignores them (lib/email/sender-auth.ts).
 */
function cleanPatterns(raw: unknown): SenderPattern[] | null {
  if (!Array.isArray(raw)) return null
  const out: SenderPattern[] = []
  for (const p of raw) {
    if (!p || typeof p !== 'object') return null
    const { type, value, active } = p as Record<string, unknown>
    if (typeof value !== 'string' || !value.trim()) return null
    if (type === 'display_name') {
      if (active) return null
      out.push({ type, value: value.trim(), active: false })
      continue
    }
    if (type !== 'domain' && type !== 'email') return null
    out.push({ type, value: value.trim().toLowerCase(), active: active !== false })
  }
  return out
}

function getRawClient() {
  return createRawClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  )
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ clientId: string }> }
) {
  const userSession = await getUser()
  if (!userSession || !userSession.tenant_id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const tenantId = userSession.tenant_id
  const { clientId } = await params

  const supabase = getRawClient()

  const { data: existing, error: fetchError } = await supabase
    .from('client_email_config')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('client_id', clientId)
    .maybeSingle()

  if (fetchError) {
    return NextResponse.json({ error: fetchError.message }, { status: 500 })
  }

  if (existing) {
    return NextResponse.json({ config: existing as ClientEmailConfig })
  }

  // No row exists — insert default and return it
  const { data: inserted, error: insertError } = await supabase
    .from('client_email_config')
    .insert({ tenant_id: tenantId, client_id: clientId })
    .select('*')
    .single()

  if (insertError) {
    return NextResponse.json({ error: insertError.message }, { status: 500 })
  }

  return NextResponse.json({ config: inserted as ClientEmailConfig }, { status: 201 })
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ clientId: string }> }
) {
  const userSession = await getUser()
  if (!userSession || !userSession.tenant_id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  const tenantId = userSession.tenant_id
  const { clientId } = await params

  const body = await req.json().catch(() => null) as Record<string, unknown> | null
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }

  // Only these fields can be changed — never tenant_id, client_id or id, which
  // would let a request move the row to another company or client.
  const update: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if ('sender_patterns' in body) {
    const patterns = cleanPatterns(body.sender_patterns)
    if (!patterns) {
      return NextResponse.json({ error: 'Sender rules must be a domain or an email address. Display-name rules are no longer accepted: anyone can type any name.' }, { status: 400 })
    }
    update.sender_patterns = patterns
  }
  for (const key of ['insurer_hint', 'custom_parsing_notes', 'default_work_order_type'] as const) {
    if (key in body) {
      const v = body[key]
      if (v !== null && typeof v !== 'string') return NextResponse.json({ error: `${key} must be text` }, { status: 400 })
      update[key] = v
    }
  }
  if ('active' in body) {
    if (typeof body.active !== 'boolean') return NextResponse.json({ error: 'active must be true or false' }, { status: 400 })
    update.active = body.active
  }

  const supabase = getRawClient()

  const { data, error } = await supabase
    .from('client_email_config')
    .update(update)
    .eq('tenant_id', tenantId)
    .eq('client_id', clientId)
    .select('*')
    .single()

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ config: data as ClientEmailConfig })
}
