import { NextRequest, NextResponse } from 'next/server'
import { permissionDenied } from '@/lib/permissions/http'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { createServiceClient } from '@/lib/supabase/server'
import { APPROVED_QUOTE_STATUSES, QuoteEditError, updateQuote } from '@/lib/quotes/service'
import { recordActivity } from '@/lib/activity/log'

const STATUS_WORDS: Record<string, string> = {
  draft: 'back to draft', ready: 'ready to send', sent: 'sent', approved: 'approved',
  partially_approved: 'partly approved', rejected: 'declined',
}
const money = (n: number | null | undefined) => (typeof n === 'number' ? ` ($${n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})` : '')

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ quoteId: string }> }
) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const { quoteId } = await params
  const tenantId = me.tenantId

  const supabase = createServiceClient()

  const { data: quote, error } = await supabase
    .from('quotes')
    .select('*')
    .eq('id', quoteId)
    .eq('tenant_id', tenantId)
    .single()

  if (error || !quote) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  const { data: items } = await supabase
    .from('scope_items')
    .select('*')
    .eq('quote_id', quoteId)
    .eq('tenant_id', tenantId)
    .order('sort_order', { ascending: true })

  return NextResponse.json({ ...quote, items: items ?? [] })
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ quoteId: string }> }
) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'jobs.edit')
  if (denied) return denied
  const { quoteId } = await params
  const body = await req.json()
  const { tenantId: _clientTenantId, ...updates } = body as Record<string, unknown>
  const tenantId = me.tenantId

  try {
    const db = createServiceClient()
    // A status change is a workflow moment (approved, declined, sent…): say what it was before
    const before = 'status' in updates
      ? (await db.from('quotes').select('status').eq('id', quoteId).eq('tenant_id', tenantId).maybeSingle()).data?.status ?? null
      : null
    const data = await updateQuote(db, tenantId, quoteId, updates)
    if ('status' in updates && data.status && data.status !== before) {
      const approved = APPROVED_QUOTE_STATUSES.includes(data.status)
      // Named as by voice or from a card: approve_quote, or update_quote with the status
      await recordActivity({
        tenantId, userId: me.userId, action: 'jobs.edit', via: 'app', jobId: data.job_id,
        summary: `Quote ${data.quote_ref ?? ''} ${STATUS_WORDS[data.status] ?? data.status}${approved ? money(data.approved_amount) : ''}`.replace(/\s+/g, ' ').trim(),
        event: approved ? 'approve_quote' : 'update_quote',
        facts: { quote_id: data.id, quote_ref: data.quote_ref ?? null, from: before, to: data.status, approved_amount: data.approved_amount ?? null },
        service: db,
      })
    }
    return NextResponse.json(data)
  } catch (err) {
    if (err instanceof QuoteEditError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ quoteId: string }> }
) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'records.delete')
  if (denied) return denied
  const { quoteId } = await params
  const tenantId = me.tenantId

  const supabase = createServiceClient()

  const { error } = await supabase
    .from('quotes')
    .update({ is_active_version: false })
    .eq('id', quoteId)
    .eq('tenant_id', tenantId)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ success: true })
}
