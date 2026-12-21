// The bits of action cards the browser needs (the card view, the star, the
// mail list). Kept apart from cards.ts, which reaches server-only code
// (notifications, AI grading) that can't go into a browser page.

export const THEN_TOOL = 'then'

export type CardCategory = 'invoice' | 'attend_submit' | 'other'

/** The star symbols, in the order a click cycles through them */
export const CATEGORIES: { key: CardCategory; label: string }[] = [
  { key: 'invoice', label: 'Invoices to pay' },
  { key: 'attend_submit', label: 'Attend and Submit' },
  { key: 'other', label: 'Everything else' },
]

export const isCategory = (v: unknown): v is CardCategory => CATEGORIES.some(c => c.key === v)

/** The next star after this one; null after the last (the star comes off) */
export function nextCategory(current: CardCategory | null): CardCategory | null {
  if (!current) return CATEGORIES[0].key
  const i = CATEGORIES.findIndex(c => c.key === current)
  return CATEGORIES[i + 1]?.key ?? null
}

/** The conversation a card is about: an email card's own, or the one a follow-up was set from */
export const cardThreadId = (c: { source: string; source_ref: string | null; follow_up?: { thread_id: string | null } | null }): string | null =>
  c.source === 'email' ? c.source_ref : c.follow_up?.thread_id ?? null
