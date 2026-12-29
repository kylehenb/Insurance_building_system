// Who can start a live AI call while it's a trial (tech spec §32). Each call
// costs money, and preview links can't be signed in to, so it takes a passcode.
import { scryptSync, timingSafeEqual } from 'crypto'

const SALT = 'guided-live-trial'
/** Random, 50 bits, kept by the owner. Only its slow hash is here. */
const PASSCODE_HASH = '991af1fd8536bc486506bf358a5429fe7d8b65ece6cfeb3e83ec8a4b1568363d'
/** Calls, starts after a pause and reconnections in a day, over everyone: stops a leaked passcode costing much. */
export const DAILY_LIMIT = 200

export const passcodeHash = (code: string) => scryptSync(code.toLowerCase().replace(/[^a-z0-9]/g, ''), SALT, 32).toString('hex')
export function passcodeOk(code: unknown): boolean {
  if (typeof code !== 'string' || code.length > 40) return false
  return timingSafeEqual(Buffer.from(passcodeHash(code), 'hex'), Buffer.from(process.env.GUIDED_LIVE_PASSCODE_HASH || PASSCODE_HASH, 'hex'))
}
