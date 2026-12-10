import { describe, it, expect } from 'vitest'
import { planPlacement, getFollowsWorkOrderId, mergeFollowsWorkOrderId, type PlacementWorkOrder } from '@/lib/work-orders/placement'
import { getUnallocatedScopeItems, resolveOwnedScopeItems } from '@/lib/work-orders/scope-item-ownership'

// The placement rule: a trade's one unsent work order takes new approved
// lines; none (or only sent ones) means a new work order after the last sent
// one; several unsent means the office chooses. Make safes and cancelled work
// orders never take lines.

const wo = (over: Partial<PlacementWorkOrder> & { id: string }): PlacementWorkOrder => ({
  tradeLabel: 'Painter', sent: false, workType: 'repair', status: 'pending', createdAt: '2026-01-01', ...over,
})
const line = (id: string, trade: string, quote_id = 'q1') => ({ id, trade, quote_id })

describe('planPlacement', () => {
  it('combines lines from several quotes onto the trade\'s one unsent work order, matching the trade loosely', () => {
    const plan = planPlacement([line('a', 'Painter', 'q1'), line('b', ' painter ', 'q2')], [wo({ id: 'w1' })])
    expect(plan).toEqual({ addToExisting: [{ workOrderId: 'w1', trade: 'Painter', itemIds: ['a', 'b'] }], createNew: [], needsChoice: [] })
  })

  it('makes a new work order after the last sent one when the trade has no unsent one', () => {
    const plan = planPlacement([line('a', 'Painter', 'q3')], [
      wo({ id: 'w1', sent: true, createdAt: '2026-01-01' }),
      wo({ id: 'w2', sent: true, createdAt: '2026-02-01' }),
    ])
    expect(plan.createNew).toEqual([{ trade: 'Painter', itemIds: ['a'], quoteId: 'q3', followsWorkOrderId: 'w2' }])
    expect(plan.addToExisting).toEqual([])
  })

  it('makes a new work order for a trade with none, ignoring make safes and cancelled ones', () => {
    const plan = planPlacement([line('a', 'Painter')], [
      wo({ id: 'ms', workType: 'make_safe' }),
      wo({ id: 'x', status: 'cancelled' }),
    ])
    expect(plan.createNew).toEqual([{ trade: 'Painter', itemIds: ['a'], quoteId: 'q1', followsWorkOrderId: null }])
  })

  it('asks when a trade has several unsent work orders, oldest first', () => {
    const plan = planPlacement([line('a', 'Painter')], [wo({ id: 'w2', createdAt: '2026-03-01' }), wo({ id: 'w1', createdAt: '2026-02-01' })])
    expect(plan.needsChoice).toEqual([{ trade: 'Painter', itemIds: ['a'], workOrderIds: ['w1', 'w2'] }])
  })

  it('handles each trade on its own', () => {
    const plan = planPlacement([line('a', 'Painter'), line('b', 'Electrician')], [wo({ id: 'w1' }), wo({ id: 'e1', tradeLabel: 'Electrician', sent: true })])
    expect(plan.addToExisting.map(a => a.workOrderId)).toEqual(['w1'])
    expect(plan.createNew.map(c => [c.trade, c.followsWorkOrderId])).toEqual([['Electrician', 'e1']])
  })
})

describe('ownership', () => {
  const item = (over: Record<string, unknown>) => ({ id: 'i', trade: 'Painter', approval_status: null, assigned_work_order_id: null, quote_id: 'q1', ...over }) as never

  it('a work order owns only the lines placed on it', () => {
    const items = [item({ id: 'a', assigned_work_order_id: 'w1' }), item({ id: 'b' }), item({ id: 'c', assigned_work_order_id: 'w2' })]
    expect(resolveOwnedScopeItems({ id: 'w1' }, items).map((i: { id: string }) => i.id)).toEqual(['a'])
  })

  it('unallocated lines have a trade, weren\'t declined and aren\'t on a work order', () => {
    const items = [item({ id: 'a' }), item({ id: 'b', approval_status: 'declined' }), item({ id: 'c', trade: ' ' }), item({ id: 'd', assigned_work_order_id: 'w1' })]
    expect(getUnallocatedScopeItems(items).map((i: { id: string }) => i.id)).toEqual(['a'])
  })

  it('keeps which work order a later one follows in its notes, alongside its other notes', () => {
    const notes = mergeFollowsWorkOrderId(JSON.stringify({ cushion_days: 2 }), 'w1')
    expect(getFollowsWorkOrderId(notes)).toBe('w1')
    expect(JSON.parse(notes).cushion_days).toBe(2)
    expect(getFollowsWorkOrderId(null)).toBeNull()
  })
})
