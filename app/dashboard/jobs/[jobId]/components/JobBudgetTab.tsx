'use client'

import { JobCostsPanel } from '@/components/costs/JobCostsPanel'

// Job Budget: the job's costs and margin (tech spec §28.7)
export function JobBudgetTab({ jobId }: { jobId: string }) {
  return (
    <div style={{ padding: '20px 24px 40px', maxWidth: 980 }}>
      <JobCostsPanel jobId={jobId} />
    </div>
  )
}
