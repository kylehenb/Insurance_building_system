import type { Database } from '@/lib/supabase/database.types'
import { isPreliminary, preliminaryRate } from '@/lib/quotes/preliminaries'

// What the insurer approved on a quote: which items, and what they come to.
// The one place this is worked out — quotes.approved_amount, the scope of
// works, the signing documents and the work orders all use it, so an item the
// insurer declined can't be left out of one and still counted in another.

type Quote = Database['public']['Tables']['quotes']['Row']
type ScopeItem = Database['public']['Tables']['scope_items']['Row']

export type PricedItem = Pick<ScopeItem, 'approval_status' | 'line_total' | 'qty' | 'preliminary_formula' | 'room'>

const DEFAULT_MARKUP_PCT = 0.2
const DEFAULT_GST_PCT = 0.1
const round2 = (n: number) => Math.round(n * 100) / 100

/**
 * On a partly approved quote only the items marked approved count; on any
 * other, everything the insurer didn't decline (approving in full doesn't
 * mark each item).
 */
export function isApprovedItem(quote: Pick<Quote, 'status'>, item: Pick<ScopeItem, 'approval_status'>): boolean {
  return quote.status === 'partially_approved' ? item.approval_status === 'approved' : item.approval_status !== 'declined'
}

/**
 * The approved total inc GST: approved lines, plus builder's margin, plus GST.
 * Pass ALL the quote's items, declined ones included. When some weren't
 * approved, the approved preliminaries (insurance, levies) are priced again on
 * what's left; the saved items keep the prices the insurer was quoted. A quote
 * with no items has only its recorded amount to go by.
 */
export function approvedQuoteTotal(
  quote: Pick<Quote, 'status' | 'markup_pct' | 'gst_pct' | 'approved_amount' | 'total_amount'>,
  allItems: PricedItem[],
): number {
  if (!allItems.length) return Number(quote.approved_amount ?? quote.total_amount ?? 0)
  const approved = allItems.filter(i => isApprovedItem(quote, i))
  const sum = (items: PricedItem[]) => items.reduce((s, i) => s + (i.line_total ?? 0), 0)

  let subtotal = sum(approved)
  if (approved.length < allItems.length) {
    const works = sum(approved.filter(i => !isPreliminary(i)))
    subtotal = approved.filter(isPreliminary).reduce((s, i) => {
      const rate = preliminaryRate(i.preliminary_formula!, works)
      return s + (rate == null ? i.line_total ?? 0 : i.qty ? i.qty * rate : rate)
    }, works)
  }
  return round2(subtotal * (1 + (quote.markup_pct ?? DEFAULT_MARKUP_PCT)) * (1 + (quote.gst_pct ?? DEFAULT_GST_PCT)))
}
