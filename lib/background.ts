import { after } from 'next/server'
import { logError } from '@/lib/health/errors'

/**
 * Runs work after the response has gone (Next's after()), so the caller isn't
 * kept waiting — e.g. IRC sorting what the owner said while Claude carries on.
 * Outside a request (tests, scripts) it just starts it. Never throws; a
 * failure goes to the health check's errors.
 */
export function later(source: string, task: () => Promise<unknown>, ctx: { tenantId?: string | null } = {}): void {
  const run = () => task().catch(err => logError(source, err, { tenantId: ctx.tenantId ?? null }))
  try {
    after(run)
  } catch {
    void run()
  }
}
