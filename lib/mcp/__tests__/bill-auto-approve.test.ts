import { describe, it, expect, vi } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'

// Auto-approve by voice (§28.10): lists trades with their record, switches one by name.

vi.mock('@/lib/work-orders/work-order-pdf', () => ({ workOrderAmountFor: () => null }))
const { billAutoApproveTool } = await import('../tools/bill-auto-approve')

const db: Record<string, Row[]> = {
  trades: [{ id: 'ta', tenant_id: 't1', business_name: 'Dave\'s Plumbing' }, { id: 'tb', tenant_id: 't1', business_name: 'Sparky Co' }],
  bills: [
    { id: 'b1', tenant_id: 't1', trade_id: 'ta', status: 'approved', decided_by: 'u1', decided_at: '2026-12-01T00:00:00Z', ai_reading: null, flags: [], created_at: '2026-12-01' },
    { id: 'b2', tenant_id: 't1', trade_id: 'tb', status: 'received', ai_reading: null, flags: [], created_at: '2026-12-02' },
  ],
  trade_auto_approve: [],
}
const ctx = { supabase: fakeSupabase(db) as never, tenantId: 't1', userId: 'u1' }

describe('bill_auto_approve', () => {
  it('needs bills.approve, lists, and switches a trade by name', async () => {
    expect(billAutoApproveTool.permission).toBe('bills.approve')
    const list = await billAutoApproveTool.run({}, ctx)
    expect(list.text).toContain('Dave\'s Plumbing: off — 1 of their last 1')
    const on = await billAutoApproveTool.run({ action: 'on', trade: 'dave' }, ctx)
    expect(on.text).toMatch(/on for Dave's Plumbing.*short of the usual 40/)
    expect(db.trade_auto_approve.find(r => r.trade_id === 'ta')!.enabled).toBe(true)
    expect((await billAutoApproveTool.run({ action: 'on', trade: 'nobody' }, ctx)).isError).toBe(true)
  })
})
