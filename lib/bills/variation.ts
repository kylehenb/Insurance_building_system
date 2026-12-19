import type { SupabaseClient } from '@supabase/supabase-js'
import { createFollowUp } from '@/lib/actions/followups'
import { logError } from '@/lib/health/errors'
import type { Bill, BillFlag } from './types'

// The variation-to-insurer card (tech spec §28.7). When an invoice over its
// work order's allocation is approved as a variation, the extra is the
// insurer's to pay: a to-do goes on the job's action cards for IRC to draft
// the claim (a variation quote or an email to the insurer), which the owner
// confirms as usual. One per bill: approving again after an undo doesn't
// raise a second. Never fails the approval.

const money = (n: number) => `$${n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** The to-do's words. Exported for tests. */
export function variationNote(bill: Pick<Bill, 'supplier_name' | 'invoice_number' | 'decision_note'>, over: BillFlag, ctx: { tradeName?: string | null; workOrderRef?: string | null }): string {
  const d = (over.detail ?? {}) as { over?: number; allocation?: number; total?: number }
  const who = ctx.tradeName || bill.supplier_name || 'the trade'
  return [
    `Claim a variation from the insurer: ${who}'s invoice${bill.invoice_number ? ` ${bill.invoice_number}` : ''}`,
    ctx.workOrderRef ? ` on ${ctx.workOrderRef}` : '',
    d.over != null ? ` is ${money(d.over)} over the allocation` : ' is over the allocation',
    d.allocation != null && d.total != null ? ` (${money(d.total)} invoiced against ${money(d.allocation)}, before GST)` : '',
    ', approved as a variation.',
    bill.decision_note ? ` Owner's note: ${bill.decision_note}` : '',
  ].join('')
}

export async function raiseVariationClaim(db: SupabaseClient, bill: Bill, over: BillFlag, userId: string): Promise<string | null> {
  if (!bill.job_id || bill.variation_card_id) return bill.variation_card_id ?? null
  try {
    const [trade, wo] = await Promise.all([
      bill.trade_id ? db.from('trades').select('business_name').eq('tenant_id', bill.tenant_id).eq('id', bill.trade_id).maybeSingle() : Promise.resolve({ data: null }),
      bill.work_order_id ? db.from('work_orders').select('work_order_ref').eq('tenant_id', bill.tenant_id).eq('id', bill.work_order_id).maybeSingle() : Promise.resolve({ data: null }),
    ])
    const note = variationNote(bill, over, {
      tradeName: (trade.data as { business_name: string | null } | null)?.business_name,
      workOrderRef: (wo.data as { work_order_ref: string | null } | null)?.work_order_ref,
    })
    const card = await createFollowUp(db, bill.tenant_id, userId, { jobId: bill.job_id, note, dueAt: '', todo: { mode: 'do' } })
    await db.from('bills').update({ variation_card_id: card.id }).eq('tenant_id', bill.tenant_id).eq('id', bill.id)
    return card.id
  } catch (err) {
    await logError('bills-variation', err, { tenantId: bill.tenant_id, detail: { bill_id: bill.id } })
    return null
  }
}
