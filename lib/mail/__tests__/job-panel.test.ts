import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/documents/send/email', () => ({ listJobDocuments: async () => [] }))
vi.mock('../sync', () => ({ mailDb: () => ({}) }))

import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'
import { describePhase } from '@/lib/jobs/phase-labels'
import { jobPanel, panelPhase } from '../job-context'

const job = (o: Partial<Parameters<typeof panelPhase>[0]> = {}) => ({ phase: 'awaiting_attendance', phase_step: 'book_inspection', closed_reason: null, override_stage: null, ...o })
const missed = { status: 'unscheduled', no_show_count: 1, last_no_show_at: '2026-12-03T02:00:00Z' }

describe('the phase beside an email', () => {
  it('is the job\'s own: a new job with no inspection is to be booked', async () => {
    const tables: Record<string, Row[]> = { jobs: [{ id: 'j1', tenant_id: 't1', job_number: 'IRC1001', client_id: null, contacts: [], ...job() }], inspections: [] }
    const panel = await jobPanel('t1', 'j1', fakeSupabase(tables) as never)
    expect(panel?.phase).toEqual({ label: 'Awaiting attendance', step: 'Book the inspection', warning: null })
  })

  it('reads the same as the job page, on hold, finished and closed too', () => {
    for (const j of [job(), job({ phase: 'in_repair', phase_step: 'book_trades', override_stage: 'on_hold' }), job({ phase: 'finished', phase_step: 'awaiting_payment' }), job({ phase: 'closed', phase_step: null, closed_reason: 'no_decision' })]) {
      const p = panelPhase(j, [])!
      expect([p.label, p.step].join(' · ')).toBe(describePhase(j))
    }
  })

  it('warns of a missed visit only while there\'s one to book', () => {
    expect(panelPhase(job(), [missed])?.warning).toBe('Previous no-show on 3 Dec — confirm access before booking')
    expect(panelPhase(job(), [{ ...missed, status: 'cancelled' }])?.warning).toBeNull()
    expect(panelPhase(job({ phase: 'in_repair', phase_step: 'works_underway' }), [missed])?.warning).toBeNull()
  })

  it('shows nothing until the phase is worked out', () => {
    expect(panelPhase(job({ phase: null }), [])).toBeNull()
  })
})
