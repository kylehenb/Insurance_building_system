import { NextRequest, NextResponse } from 'next/server'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { recordOperation } from '@/lib/activity/log'
import { mailDb } from '@/lib/mail/sync'
import { exportRun, RunError } from '@/lib/bills/runs'

// The run's NAB ABA file (tech spec §28.9). POST, as making it changes the
// run (draft → exported); every account is checked against the trade's
// verified one first. Upload the file in NAB Connect / Internet Banking.

type Params = { params: Promise<{ runId: string }> }

export async function POST(_req: NextRequest, { params }: Params) {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'bills.pay')
  if (denied) return denied
  const { runId } = await params
  try {
    const { filename, content, run } = await exportRun(mailDb(), { tenantId: me.tenantId, userId: me.userId, runId })
    await recordOperation({
      tenantId: me.tenantId, userId: me.userId, action: 'bills.pay', operation: 'payment_run.act',
      payload: { action: 'export', runId }, facts: { run_id: runId, run_number: run.run_number, total: run.total, export_count: run.export_count },
    })
    return new NextResponse(content, {
      headers: {
        'Content-Type': 'text/plain; charset=us-ascii',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      },
    })
  } catch (err) {
    if (err instanceof RunError) return NextResponse.json({ error: err.message }, { status: err.status })
    throw err
  }
}
