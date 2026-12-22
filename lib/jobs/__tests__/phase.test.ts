import { describe, it, expect, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { computePhase, describePhase, legacyStage, recomputePhase, recomputeStalePhases, type PhaseContext } from '../phase'

// Job phases: awaiting attendance → report & quote → awaiting decision →
// awaiting signature → in repair → invoicing → finished → closed, with the next step
// inside each, worked out from the job's records.
// A job closes only once everything on it is paid.

const job = (o: Partial<PhaseContext['job']> = {}): PhaseContext['job'] => ({
  override_stage: null, homeowner_signoff_sent_at: null, homeowner_signoff_received_at: null, completion_approved_at: null, lapsed_at: null, closed_by_hand: null, ...o,
})
const ctx = (o: Partial<PhaseContext> = {}): PhaseContext => ({ job: job(), quotes: [], reports: [], inspections: [], visits: [], invoices: [], hasAppointment: false, ...o })
const inv = (invoice_type: string, status: string) => ({ direction: 'outbound', invoice_type, status })

describe('working out the phase', () => {
  it('waits on attendance until the field app is submitted, then writes the report and quote', () => {
    expect(computePhase(ctx())).toEqual({ phase: 'awaiting_attendance', step: 'book_inspection', closedReason: null })
    expect(computePhase(ctx({ hasAppointment: true }))).toMatchObject({ phase: 'awaiting_attendance', step: 'attend' })
    // Lodging makes a draft quote and report straight away: still to attend
    const lodged = { inspections: [{ status: 'unscheduled', form_submitted_at: null }], quotes: [{ status: 'draft' }], reports: [{ report_type: 'BAR', status: 'draft' }] }
    expect(computePhase(ctx(lodged))).toMatchObject({ phase: 'awaiting_attendance', step: 'book_inspection' })
    expect(computePhase(ctx({ ...lodged, inspections: [{ status: 'appointment_confirmed', form_submitted_at: null }] }))).toMatchObject({ phase: 'awaiting_attendance', step: 'attend' })
    // The field app submitted moves it on
    expect(computePhase(ctx({ ...lodged, inspections: [{ status: 'submitted', form_submitted_at: '2026-10-31' }] }))).toMatchObject({ phase: 'assessment', step: 'write_report' })
    expect(computePhase(ctx({ inspections: [{ status: 'submitted', form_submitted_at: 'x' }], quotes: [{ status: 'ready' }] }))).toMatchObject({ phase: 'assessment', step: 'submit' })
    // A quote-only job (no inspection) is writing its quote
    expect(computePhase(ctx({ quotes: [{ status: 'draft' }] }))).toMatchObject({ phase: 'assessment', step: 'write_report' })
  })

  it('waits on the insurer once quoted, closes as no decision once lapsed, and reopens on a late approval', () => {
    expect(computePhase(ctx({ quotes: [{ status: 'sent' }] }))).toMatchObject({ phase: 'awaiting_decision', step: 'waiting_on_insurer' })
    expect(computePhase(ctx({ quotes: [{ status: 'sent' }], job: job({ lapsed_at: 'x' }) }))).toEqual({ phase: 'closed', step: null, closedReason: 'no_decision' })
    expect(computePhase(ctx({ quotes: [{ status: 'approved' }], job: job({ lapsed_at: 'x' }) }))).toMatchObject({ phase: 'awaiting_signature' })
    expect(computePhase(ctx({ quotes: [{ status: 'approved' }], job: job({ closed_by_hand: 'no_decision' }) }))).toMatchObject({ phase: 'awaiting_signature' })
  })

  it('takes a repair from signing to sign-off', () => {
    const approved = { quotes: [{ status: 'approved' }] }
    expect(computePhase(ctx(approved))).toMatchObject({ phase: 'awaiting_signature', step: 'get_signed' })
    expect(computePhase(ctx({ ...approved, job: job({ homeowner_signoff_sent_at: 'x' }) }))).toMatchObject({ phase: 'awaiting_signature', step: 'awaiting_signature' })
    expect(computePhase(ctx({ ...approved, job: job({ homeowner_signoff_received_at: 'x' }), visits: [{ status: 'unscheduled' }] }))).toMatchObject({ phase: 'in_repair', step: 'book_trades' })
    // Small jobs without signing: works started counts
    expect(computePhase(ctx({ ...approved, visits: [{ status: 'scheduled' }, { status: 'unscheduled' }] }))).toMatchObject({ phase: 'in_repair', step: 'works_underway' })
    expect(computePhase(ctx({ ...approved, visits: [{ status: 'complete' }] }))).toMatchObject({ phase: 'in_repair', step: 'record_signoff' })
  })

  it('waits on signed documents and the excess, not payment, once they go out for signing', () => {
    const approved = { quotes: [{ status: 'approved' }], visits: [{ status: 'unscheduled' }] }
    // A signing request out counts as sent, even if the job wasn't marked
    const out = { ...approved, signing: [{ status: 'viewed', stage_confirmed_at: null }] }
    expect(computePhase(ctx(out))).toMatchObject({ phase: 'awaiting_signature', step: 'awaiting_signature' })
    // With the excess invoice still to be paid
    expect(computePhase(ctx({ ...out, invoices: [inv('assessment', 'sent'), inv('excess', 'sent')] }))).toMatchObject({ phase: 'awaiting_signature', step: 'awaiting_signature_excess' })
    expect(computePhase(ctx({ ...out, invoices: [inv('excess', 'paid')] }))).toMatchObject({ step: 'awaiting_signature' })
    // An early make-safe raised as a custom invoice isn't the works being invoiced
    expect(computePhase(ctx({ ...out, invoices: [inv('custom', 'sent'), inv('excess', 'sent'), inv('make_safe', 'voided')] }))).toMatchObject({ phase: 'awaiting_signature', step: 'awaiting_signature_excess' })
    expect(computePhase(ctx({ ...approved, invoices: [inv('custom', 'paid'), inv('excess', 'paid')] }))).toMatchObject({ phase: 'awaiting_signature', step: 'get_signed' })
    // Signed, waiting for the office to confirm it
    expect(computePhase(ctx({ ...approved, signing: [{ status: 'signed', stage_confirmed_at: null }] }))).toMatchObject({ phase: 'awaiting_signature', step: 'confirm_signature' })
    expect(computePhase(ctx({ ...approved, signing: [{ status: 'signed', stage_confirmed_at: 'x' }], job: job({ homeowner_signoff_received_at: 'x' }) }))).toMatchObject({ phase: 'in_repair', step: 'book_trades' })
    // A custom invoice beside the works invoice is part of it
    expect(computePhase(ctx({ ...approved, invoices: [inv('quoted_amounts', 'sent'), inv('custom', 'sent')] }))).toMatchObject({ phase: 'finished', step: 'awaiting_payment' })
  })

  it('invoices once the works are done, and closes when everything is paid', () => {
    const done = { quotes: [{ status: 'approved' }], job: job({ completion_approved_at: 'x' }) }
    expect(computePhase(ctx({ ...done, invoices: [{ direction: 'inbound', invoice_type: 'standard', status: 'pending' }] }))).toMatchObject({ phase: 'invoicing', step: 'trade_invoices' })
    expect(computePhase(ctx(done))).toMatchObject({ phase: 'invoicing', step: 'invoice_insurer' })
    expect(computePhase(ctx({ ...done, invoices: [inv('assessment', 'paid'), inv('quoted_amounts', 'sent')] }))).toMatchObject({ step: 'awaiting_payment' })
    // The excess is owed too
    expect(computePhase(ctx({ ...done, invoices: [inv('quoted_amounts', 'paid'), inv('excess', 'sent')] }))).toMatchObject({ phase: 'finished', step: 'awaiting_payment' })
    expect(computePhase(ctx({ ...done, invoices: [inv('quoted_amounts', 'paid'), inv('excess', 'paid'), inv('assessment', 'voided')] }))).toEqual({ phase: 'closed', step: null, closedReason: 'complete' })
  })

  it('closes a declined claim once its report fee is paid', () => {
    expect(computePhase(ctx({ quotes: [{ status: 'rejected' }], invoices: [inv('assessment', 'draft')] }))).toMatchObject({ phase: 'invoicing', step: 'invoice_fee' })
    expect(computePhase(ctx({ quotes: [{ status: 'rejected' }], invoices: [inv('assessment', 'sent')] }))).toMatchObject({ phase: 'finished', step: 'awaiting_payment' })
    expect(computePhase(ctx({ quotes: [{ status: 'rejected' }], invoices: [inv('assessment', 'paid')] }))).toEqual({ phase: 'closed', step: null, closedReason: 'declined' })
  })

  it('takes a report-only job straight to invoicing, and closes it when paid', () => {
    const sent = { reports: [{ report_type: 'make_safe', status: 'sent' }] }
    expect(computePhase(ctx(sent))).toMatchObject({ phase: 'invoicing', step: 'invoice_fee' })
    expect(computePhase(ctx({ ...sent, invoices: [inv('make_safe', 'sent')] }))).toMatchObject({ phase: 'finished', step: 'awaiting_payment' })
    expect(computePhase(ctx({ ...sent, invoices: [inv('make_safe', 'paid')] }))).toMatchObject({ phase: 'closed', closedReason: 'complete' })
  })

  it('finishes a repair only once the homeowner is happy and the certificate is sent', () => {
    const at = (created_at: string, status = 'sent') => ({ ...inv('quoted_amounts', status), created_at })
    const approved = { quotes: [{ status: 'approved' }] }
    // Invoiced from now on with no certificate: the homeowner's OK is still to get
    expect(computePhase(ctx({ ...approved, invoices: [at('2026-12-30T00:00:00Z')] }))).toMatchObject({ phase: 'in_repair', step: 'record_signoff' })
    expect(computePhase(ctx({ ...approved, invoices: [at('2026-12-30T00:00:00Z')], job: job({ completion_approved_at: '2026-12-30T00:00:00Z' }) }))).toMatchObject({ phase: 'finished' })
    // Invoiced before the certificate counted: finished
    expect(computePhase(ctx({ ...approved, invoices: [at('2026-11-12T00:00:00Z')] }))).toMatchObject({ phase: 'finished' })
  })

  it('goes back to repair for work sent out since it was invoiced, but not for work never sent', () => {
    const base = { quotes: [{ status: 'approved' }], invoices: [{ ...inv('quoted_amounts', 'sent'), created_at: '2026-10-05T00:00:00Z' }] }
    const wo = (status: string, created_at = '2026-12-18T00:00:00Z') => ({ id: 'w1', status, created_at })
    expect(computePhase(ctx({ ...base, workOrders: [wo('engaged')], visits: [{ status: 'unscheduled', work_order_id: 'w1' }] }))).toMatchObject({ phase: 'in_repair', step: 'works_underway' })
    // Never sent (not needed, or done in-house), sent before the invoice, done, or billed by the trade
    expect(computePhase(ctx({ ...base, workOrders: [wo('pending')] }))).toMatchObject({ phase: 'finished' })
    expect(computePhase(ctx({ ...base, workOrders: [wo('engaged', '2026-09-01T00:00:00Z')] }))).toMatchObject({ phase: 'finished' })
    expect(computePhase(ctx({ ...base, workOrders: [wo('engaged')], visits: [{ status: 'complete', work_order_id: 'w1' }] }))).toMatchObject({ phase: 'finished' })
    expect(computePhase(ctx({ ...base, workOrders: [wo('invoice_received')] }))).toMatchObject({ phase: 'finished' })
  })

  it('finishes an undecided job while its report fee shows unpaid', () => {
    const lapsed = { quotes: [{ status: 'sent' }], job: job({ lapsed_at: 'x' }) }
    expect(computePhase(ctx({ ...lapsed, invoices: [inv('assessment', 'sent')] }))).toMatchObject({ phase: 'finished', step: 'awaiting_payment' })
    expect(computePhase(ctx({ ...lapsed, invoices: [inv('assessment', 'paid')] }))).toEqual({ phase: 'closed', step: null, closedReason: 'no_decision' })
  })

  it('closes a cancelled job, and one closed by hand', () => {
    expect(computePhase(ctx({ job: job({ override_stage: 'cancelled' }), quotes: [{ status: 'approved' }] }))).toEqual({ phase: 'closed', step: null, closedReason: 'cancelled' })
    expect(computePhase(ctx({ job: job({ closed_by_hand: 'complete' }) }))).toMatchObject({ phase: 'closed', closedReason: 'complete' })
  })

  it('says it in words, and keeps the old stage key in step', () => {
    expect(describePhase({ phase: 'in_repair', phase_step: 'book_trades', closed_reason: null })).toBe('In repair · Book the trades')
    expect(describePhase({ phase: 'awaiting_attendance', phase_step: 'attend', closed_reason: null })).toBe('Awaiting attendance · Booked — attend')
    expect(describePhase({ phase: 'awaiting_signature', phase_step: 'awaiting_signature_excess', closed_reason: null })).toBe('Awaiting signature · Waiting on signed documents and the excess')
    expect(describePhase({ phase: 'closed', phase_step: null, closed_reason: 'no_decision', override_stage: null })).toBe('Closed · No decision')
    expect(describePhase({ phase: 'awaiting_decision', phase_step: 'waiting_on_insurer', closed_reason: null, override_stage: 'on_hold' })).toBe('On hold — Awaiting decision · Waiting on the insurer')
    expect(legacyStage({ phase: 'awaiting_decision', step: 'waiting_on_insurer', closedReason: null })).toBe('sent_awaiting_approval')
    expect(legacyStage({ phase: 'closed', step: null, closedReason: 'no_decision' })).toBe('complete')
    expect(legacyStage({ phase: 'in_repair', step: 'get_signed', closedReason: null }, 'on_hold')).toBe('on_hold')
  })
})

describe('saving the phase', () => {
  const tables: Record<string, Row[]> = {}
  const db = fakeSupabase(tables) as never
  beforeEach(() => {
    for (const k of Object.keys(tables)) delete tables[k]
    tables.jobs = [{ id: 'j1', tenant_id: 't1', phase: null, phase_since: null, phase_stale: true, current_stage: 'awaiting_schedule', created_at: '2026-04-01T00:00:00Z', override_stage: null, lapsed_at: null, closed_by_hand: null }]
    tables.quotes = [{ job_id: 'j1', is_active_version: true, status: 'sent', created_at: '2026-04-10T00:00:00Z' }]
  })

  it('works out flagged jobs, starting a long wait\'s clock when its quote went, and keeps the old stage in step', async () => {
    expect(await recomputeStalePhases(db)).toBe(1)
    expect(tables.jobs[0]).toMatchObject({ phase: 'awaiting_decision', phase_step: 'waiting_on_insurer', phase_since: '2026-04-10T00:00:00Z', phase_stale: false, current_stage: 'sent_awaiting_approval' })
    // Moving on later starts the new phase's clock now
    tables.quotes[0].status = 'approved'
    const at = new Date('2026-11-02T00:00:00Z')
    await recomputePhase(db, 'j1', at)
    expect(tables.jobs[0]).toMatchObject({ phase: 'awaiting_signature', phase_since: at.toISOString(), current_stage: 'approved_awaiting_signoff' })
  })

  it('stays lapsed while finished and unpaid, and reopens on a late approval', async () => {
    tables.jobs[0].lapsed_at = '2026-11-01T00:00:00Z'
    tables.invoices = [{ job_id: 'j1', direction: 'outbound', invoice_type: 'assessment', status: 'sent', created_at: '2026-04-10T00:00:00Z' }]
    await recomputePhase(db, 'j1')
    expect(tables.jobs[0]).toMatchObject({ phase: 'finished', lapsed_at: '2026-11-01T00:00:00Z' })
    tables.quotes[0].status = 'approved'
    await recomputePhase(db, 'j1')
    expect(tables.jobs[0]).toMatchObject({ phase: 'awaiting_signature', lapsed_at: null })
  })

  it('puts each change in the job\'s ledger, but not the first time it\'s worked out or when nothing moved', async () => {
    await recomputeStalePhases(db)
    expect(tables.activity_log ?? []).toHaveLength(0)
    await recomputePhase(db, 'j1')
    expect(tables.activity_log ?? []).toHaveLength(0)
    tables.quotes[0].status = 'approved'
    await recomputePhase(db, 'j1')
    expect(tables.activity_log).toEqual([expect.objectContaining({
      tenant_id: 't1', job_id: 'j1', user_id: null, via: 'system', action: 'job.phase',
      summary: expect.stringMatching(/^Moved to Awaiting signature · .+ \(was Awaiting decision\)$/),
    })])
  })
})
