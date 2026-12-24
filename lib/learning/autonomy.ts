import type { SupabaseClient } from '@supabase/supabase-js'

// How much proof a kind of decision needs before it may run by itself (tech
// spec §24.7, "Risk and the bar"). Two ideas:
//
// 1. Narrow kinds. "Send email" to an insurer and "send email" to a trade
//    are different decisions with different track records, so the
//    general-purpose sends are split by who they go to (the audience). A
//    weak kind then never holds back a strong one.
// 2. The bar rises with risk. An internal note can run by itself after 10
//    untouched in a row; an email to a trade needs 19 of the last 20; anything
//    to an insurer or a homeowner, or about money, needs 39 of the last 40.
//    "Untouched" is exact: an edit counts against it like a skip does.
//    The test is the lower bound of the 95% Wilson interval on the share
//    confirmed untouched, so a short lucky run can't pass a high bar.

export type Risk = 'low' | 'medium' | 'high'
export type Audience = 'insurer' | 'insured' | 'trade' | 'other'

/** For each risk: how many recent decisions are looked at, and the lowest likely accuracy allowed */
export const BAR: Record<Risk, { last: number; floor: number }> = {
  low: { last: 10, floor: 0.7 },
  medium: { last: 20, floor: 0.75 },
  high: { last: 40, floor: 0.85 },
}

/** Lower bound of the 95% Wilson score interval: how good it at least is, given how few cases there are */
export function wilsonLower(accepted: number, n: number, z = 1.96): number {
  if (!n) return 0
  const p = accepted / n
  const z2 = z * z
  return (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / (1 + z2 / n)
}

/** Whether a run of decisions clears the bar for its risk */
export function clearsBar(risk: Risk, accepted: number, decided: number): boolean {
  const bar = BAR[risk]
  return decided >= bar.last && wilsonLower(accepted, decided) >= bar.floor
}

/** General-purpose sends: who they went to decides their kind */
export const AUDIENCE_TOOLS = new Set(['send_email', 'reply_to_email'])

export const AUDIENCE_LABEL: Record<Audience, string> = {
  insurer: 'to an insurer', insured: 'to a homeowner', trade: 'to a trade', other: 'to anyone else',
}

/** A step's kind: its tool, and for a general-purpose send who it went to ("send_email:trade") */
export const stepKind = (tool: string, audience?: Audience | null): string =>
  AUDIENCE_TOOLS.has(tool) ? `${tool}:${audience ?? 'other'}` : tool

/** The tool a step kind is about */
export const kindTool = (kind: string): string => kind.split(':')[0]

/** Inside the office: nothing leaves it */
const LOW = new Set([
  'add_job_note', 'add_todo', 'set_follow_up', 'change_follow_up', 'file_conversation', 'link_email_to_job',
  'star_email', 'organise_emails', 'save_draft', 'add_job_appointment', 'save_email', 'save_email_photos',
])

/** Goes to a trade, or changes the job's own record */
const MEDIUM = new Set([
  'send_email:trade', 'reply_to_email:trade', 'send_email:other', 'reply_to_email:other',
  'send_work_order', 'create_work_order', 'create_work_orders_from_quote', 'update_work_order',
  'book_trade_visit', 'book_inspection', 'update_job_details', 'update_job_contact', 'link_order_to_job',
])

/**
 * How much is at stake when a kind of decision is wrong. Anything not listed
 * — insurers, homeowners, money, closing jobs, and whatever is new — is high.
 * Whole action cards are high: a card can carry anything.
 */
export function riskOf(feature: string, kind: string): Risk {
  if (feature !== 'action_step') return 'high'
  if (LOW.has(kind)) return 'low'
  if (MEDIUM.has(kind)) return 'medium'
  return 'high'
}

const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi
const emails = (v: unknown): string[] => [...new Set((JSON.stringify(v ?? '').match(EMAIL) ?? []).map(e => e.toLowerCase()))]
const domain = (e: string | null | undefined) => (e ? e.split('@')[1] ?? null : null)

/** Order of what decides the audience when an email goes to several kinds of people: the riskiest wins */
const RANK: Audience[] = ['insured', 'insurer', 'trade', 'other']

/**
 * Who an email goes to: the job's homeowner, an insurer (its order sender, a
 * client's address or that sender's domain), one of the office's trades, or
 * someone else. When there's no address on the step (a reply), the person
 * the card was about is who it goes to. Never throws: 'other' when unsure.
 */
export async function audienceOf(
  db: SupabaseClient, tenantId: string, jobId: string | null, args: Record<string, unknown>, fallback?: string | null,
): Promise<Audience> {
  try {
    const to = emails({ to: args.to, cc: args.cc })
    if (!to.length && fallback) to.push(fallback.toLowerCase())
    if (!to.length) return 'other'
    const found = new Set<Audience>()

    let insurerDomains = new Set<string>()
    if (jobId) {
      const { data } = await db.from('jobs').select('insured_email, order_sender_email, client_id').eq('tenant_id', tenantId).eq('id', jobId).maybeSingle()
      const job = data as { insured_email: string | null; order_sender_email: string | null; client_id: string | null } | null
      const insured = emails(job?.insured_email)
      if (to.some(e => insured.includes(e))) found.add('insured')
      const sender = job?.order_sender_email?.toLowerCase() ?? null
      if (sender && to.includes(sender)) found.add('insurer')
      const d = domain(sender)
      if (d) insurerDomains = new Set([d])
    }
    const { data: clients } = await db.from('clients').select('submission_email, adjuster_submission_email').eq('tenant_id', tenantId)
    const clientEmails = emails(clients)
    for (const e of clientEmails) { const d = domain(e); if (d) insurerDomains.add(d) }
    if (to.some(e => clientEmails.includes(e) || insurerDomains.has(domain(e) ?? ''))) found.add('insurer')

    const { data: trades } = await db.from('trades').select('contact_email').eq('tenant_id', tenantId)
    const tradeEmails = emails(trades)
    if (to.some(e => tradeEmails.includes(e))) found.add('trade')

    return RANK.find(a => found.has(a)) ?? 'other'
  } catch {
    return 'other'
  }
}
