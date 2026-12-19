import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { withCronRun } from '@/lib/health/cron'
import { emailUnreadTexts } from '@/lib/phone/unread-email'

// The backup for a missed notification (lib/phone/unread-email.ts): texts
// still unread after the line's set minutes are emailed once. Vercel cron,
// every 5 minutes.

export const maxDuration = 60

async function run(req: NextRequest): Promise<NextResponse> {
  const secret = process.env.CRON_SECRET
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  return NextResponse.json(await emailUnreadTexts(createServiceClient()))
}

export const GET = withCronRun('/api/phone/unread-email', run)
