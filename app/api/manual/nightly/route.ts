import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { writeAllManuals } from '@/lib/manual/writer'
import { withCronRun } from '@/lib/health/cron'

export const dynamic = 'force-dynamic'
export const maxDuration = 300

// The office manual's nightly write (tech spec §27), half an hour after the
// learning review: a company with no manual gets its first draft from the
// last 3 months; otherwise the lessons changed since are merged into the
// pages. Nothing changed: no model call.

function checkCronAuth(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET
  return !!cronSecret && req.headers.get('authorization') === `Bearer ${cronSecret}`
}

async function runGet(req: NextRequest): Promise<NextResponse> {
  if (!checkCronAuth(req)) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!process.env.ANTHROPIC_API_KEY) return NextResponse.json({ ok: true, skipped: 'No ANTHROPIC_API_KEY' })
  try {
    const results = await writeAllManuals(createServiceClient())
    return NextResponse.json({ ok: true, results })
  } catch (err) {
    console.error('[manual-nightly] failed:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 })
  }
}

// Each run is recorded for the health watcher (tech spec §25)
export const GET = withCronRun('/api/manual/nightly', runGet)
