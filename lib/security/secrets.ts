import { createHash, timingSafeEqual } from 'node:crypto'

// Comparing a secret with === stops at the first wrong character, so how long
// a refusal takes hints at how much of a guess was right. These compare in
// constant time (hashing first makes the lengths equal) and refuse when the
// expected secret isn't set, so a missing env var never opens the door.

/** True when `given` is exactly `expected`, and `expected` is set. */
export function secretMatches(given: string | null | undefined, expected: string | null | undefined): boolean {
  const want = (expected ?? '').trim()
  if (!want || given == null) return false
  const a = createHash('sha256').update(given).digest()
  const b = createHash('sha256').update(want).digest()
  return timingSafeEqual(a, b)
}

/** The Vercel cron check: Authorization: Bearer <CRON_SECRET>. */
export function hasCronSecret(req: { headers: Headers }): boolean {
  const header = req.headers.get('authorization')
  if (!header?.startsWith('Bearer ')) return false
  return secretMatches(header.slice('Bearer '.length), process.env.CRON_SECRET)
}
