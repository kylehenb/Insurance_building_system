import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { approvedQuoteTotal, isApprovedItem } from '@/lib/quotes/approved'

// Data for documents built from a job's approved quotes (Scope of Works
// Authorisation, Building Contract). Read-only.

type Quote = Database['public']['Tables']['quotes']['Row']
type ScopeItem = Database['public']['Tables']['scope_items']['Row']
type Job = Database['public']['Tables']['jobs']['Row']
type Tenant = Database['public']['Tables']['tenants']['Row']

export interface QuoteDocumentContext {
  /** The signed-in user's client (RLS applies) or the service client — tenantId is always enforced. */
  supabase: SupabaseClient<Database>
  tenantId: string
}

export class QuoteDocumentError extends Error {
  constructor(message: string, public readonly status: 400 | 404 | 422 | 500) {
    super(message)
    this.name = 'QuoteDocumentError'
  }
}

export interface QuoteDocumentData {
  job: Job
  tenant: Tenant
  /** In creation order, each with approved_amount set to what its approved items come to now */
  quotes: Quote[]
  /** The approved items of those quotes: declined ones are left out */
  scopeItems: ScopeItem[]
  /** The approved total incl GST, as the Building Contract states it */
  totalInclGst: number
}

/** Quote statuses that can go into a document for the homeowner to sign. */
export const SIGNABLE_QUOTE_STATUSES = ['approved', 'partially_approved']

/**
 * Quotes and their items as a document for the homeowner uses them: approved
 * items only, and each quote's approved_amount worked out from those items
 * now, so an out-of-date saved amount can't reach a document. Pass every item,
 * declined ones included.
 */
export function approvedQuoteContent(quotes: Quote[], allItems: ScopeItem[]): Pick<QuoteDocumentData, 'quotes' | 'scopeItems' | 'totalInclGst'> {
  const priced = quotes.map(q => ({ ...q, approved_amount: approvedQuoteTotal(q, allItems.filter(i => i.quote_id === q.id)) }))
  const byId = new Map(quotes.map(q => [q.id, q]))
  return {
    quotes: priced,
    scopeItems: allItems.filter(i => { const q = byId.get(i.quote_id); return !!q && isApprovedItem(q, i) }),
    totalInclGst: Math.round(priced.reduce((sum, q) => sum + q.approved_amount, 0) * 100) / 100,
  }
}

export async function loadQuoteDocumentData(
  jobId: string,
  quoteIds: string[],
  ctx: QuoteDocumentContext,
  options: { requireApproved?: boolean } = {},
): Promise<QuoteDocumentData> {
  const { supabase, tenantId } = ctx
  const ids = [...new Set(quoteIds)]
  if (ids.length === 0) throw new QuoteDocumentError('Choose at least one quote', 400)

  const [jobRes, tenantRes, quotesRes, itemsRes] = await Promise.all([
    supabase.from('jobs').select('*').eq('id', jobId).eq('tenant_id', tenantId).maybeSingle(),
    supabase.from('tenants').select('*').eq('id', tenantId).maybeSingle(),
    supabase.from('quotes').select('*').in('id', ids).eq('tenant_id', tenantId).order('created_at', { ascending: true }),
    supabase.from('scope_items').select('*').in('quote_id', ids).eq('tenant_id', tenantId).order('sort_order', { ascending: true }),
  ])

  if (!jobRes.data) throw new QuoteDocumentError('Job not found', 404)
  if (!tenantRes.data) throw new QuoteDocumentError('Tenant not found', 404)
  const quotes = quotesRes.data ?? []
  if (quotes.length !== ids.length || quotes.some(q => q.job_id !== jobId)) {
    throw new QuoteDocumentError('One or more quotes were not found on this job', 404)
  }
  if (options.requireApproved) {
    const notApproved = quotes.filter(q => !SIGNABLE_QUOTE_STATUSES.includes(q.status ?? ''))
    if (notApproved.length > 0) {
      throw new QuoteDocumentError(
        `Only approved quotes can be sent for signature (${notApproved.map(q => q.quote_ref ?? 'quote').join(', ')} is ${notApproved[0].status ?? 'not approved'})`,
        422,
      )
    }
  }

  if (itemsRes.error) throw new QuoteDocumentError('Could not load the quotes’ items', 500)
  const content = approvedQuoteContent(quotes, itemsRes.data ?? [])
  if (content.scopeItems.length === 0) throw new QuoteDocumentError('The selected quotes have no approved scope items', 422)

  return {
    job: jobRes.data,
    tenant: tenantRes.data,
    ...content,
  }
}
