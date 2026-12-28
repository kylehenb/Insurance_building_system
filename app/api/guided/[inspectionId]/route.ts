import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import type { GuidedJob } from '@/lib/guided-inspection/job'
import { isFieldAppJob } from '@/lib/jobs/field-app'
import { createServiceClient } from '@/lib/supabase/server'

export const dynamic = 'force-dynamic'

/** The job a guided inspection link is for. The phone keeps it, to open with no signal (tech spec §32). */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ inspectionId: string }> }) {
  const session = await sessionUser()
  if (!session) return unauthorized()
  const { inspectionId } = await params

  const { data } = await createServiceClient()
    .from('inspections')
    .select('id, scheduled_date, jobs!job_id (job_number, property_address, insured_name, insurer, loss_type, claim_number, claim_description)')
    .eq('id', inspectionId)
    .eq('tenant_id', session.tenantId)
    .maybeSingle()
  const job = data?.jobs
  // Midcity's jobs are done in its own field app
  if (!data || !job || isFieldAppJob(job)) return NextResponse.json({ error: 'Inspection not found' }, { status: 404 })

  return NextResponse.json({
    id: data.id, number: job.job_number, address: job.property_address, insured: job.insured_name, insurer: job.insurer,
    lossType: job.loss_type, claimNumber: job.claim_number, description: job.claim_description, date: data.scheduled_date,
  } satisfies GuidedJob, { headers: { 'Cache-Control': 'no-store' } })
}
