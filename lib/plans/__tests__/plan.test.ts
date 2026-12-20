import { describe, it, expect } from 'vitest'
import { categoryFor, nextLook, perthTime, priorityFor, readCard, readChecks, readKept, readPlan, readVerdicts } from '../plan'
import { cardText } from '../apply'
import { breaksAt, groupBriefing } from '../briefing'
import { readyToPlan, QUIET_MS, MAX_WAIT_MS, PRESENT_MAX_MS } from '../run'

// Job plans (tech spec §26): reading what the AI gave back, and the order the briefing goes in

const AT = new Date('2026-12-04T01:00:00Z') // Fri 4 Dec, 9am Perth

describe('reading the plan', () => {
  it('reads a bare date as 8am Perth', () => {
    expect(perthTime('2026-12-07')?.toISOString()).toBe('2026-12-07T00:00:00.000Z')
    expect(perthTime('nonsense')).toBeNull()
  })

  it('reads what IRC checked or decided itself, and writes it on the card between the brief and the owner\'s lines', () => {
    const checks = readChecks([
      { what: 'Homeowner knows Friday', result: 'confirmed', why: 'Trufix email Thu 3 Dec' },
      { what: 'Accept the new date', result: 'maybe', why: 'calm job, first slip' },
      { what: '', result: 'confirmed' },
    ])
    expect(checks).toEqual([
      { what: 'Homeowner knows Friday', result: 'confirmed', why: 'Trufix email Thu 3 Dec' },
      { what: 'Accept the new date', result: 'assumed', why: 'calm job, first slip' },
    ])
    expect(cardText({ situation_type: 'other', situation_line: null, title: 't', brief: 'Moved to Fri.', desk: ['Be on site'], checks, breaks_at: null, why_then: null, who: null })).toBe(
      'Moved to Fri.\n\nIRC checked:\n- [confirmed] Homeowner knows Friday — Trufix email Thu 3 Dec\n- [assumed] Accept the new date — calm job, first slip\n\nYours to do:\n- Be on site',
    )
  })

  it('reads the job\'s one card, or none when there\'s nothing to do', () => {
    expect(readCard({ title: 'Move the plasterer to Fri', brief: 'Sparky can\'t do Monday.', breaks_at: '2026-12-05', desk: ['Finish the BAR', '', 7] })).toEqual({
      situation_type: 'other', situation_line: null,
      title: 'Move the plasterer to Fri', brief: 'Sparky can\'t do Monday.', desk: ['Finish the BAR'], checks: [], breaks_at: '2026-12-05T00:00:00.000Z', why_then: null, who: null,
    })
    // The type and the situation line, when given (an unknown type is "other")
    expect(readCard({ title: 'Book the trades', brief: 'Signed.', situation_type: 'paperwork_signed', situation_line: 'Signed and paid; no trades booked' })).toMatchObject({ situation_type: 'paperwork_signed', situation_line: 'Signed and paid; no trades booked' })
    expect(readCard({ title: 'x', brief: 'y', situation_type: 'nonsense' })!.situation_type).toBe('other')
    expect(readCard(undefined)).toBeNull()
    expect(readCard({ title: '  ' })).toBeNull()
  })

  it('keeps only steps that are on the card', () => {
    expect([...readKept(['s1', 'nope', 's2'], new Set(['s1', 's2', 's3']))]).toEqual(['s1', 's2'])
    expect(readKept('s1', new Set(['s1'])).size).toBe(0)
  })

  it('only takes verdicts on cards that are open, once each', () => {
    const v = readVerdicts([
      { card_id: 'c1', verdict: 'done', reason: 'Sent' },
      { card_id: 'c1', verdict: 'keep' },
      { card_id: 'gone', verdict: 'done' },
      { card_id: 'c2', verdict: 'weird' },
    ], new Set(['c1', 'c2']))
    expect(v).toEqual([
      { card_id: 'c1', verdict: 'done', reason: 'Sent' },
      { card_id: 'c2', verdict: 'keep', reason: '' },
    ])
  })

  it('looks again between half an hour and a fortnight away, a week if it didn\'t say', () => {
    expect(nextLook(undefined, AT).getTime() - AT.getTime()).toBe(7 * 86_400_000)
    expect(nextLook('2026-12-04T01:05:00Z', AT).getTime() - AT.getTime()).toBe(30 * 60_000)
    expect(nextLook('2027-06-01', AT).getTime() - AT.getTime()).toBe(14 * 86_400_000)
  })

  it('reads the plan, with health falling back to calm', () => {
    const plan = readPlan({ summary: 'Plasterer moved to Tue', health: 'odd', next_look_at: '2026-12-08' }, AT, 'm')
    expect(plan).toMatchObject({ summary: 'Plasterer moved to Tue', health: 'calm', next_look_at: '2026-12-08T00:00:00.000Z', model: 'm', dates: [] })
  })

  it('makes soon things urgent, and owner-only work Attend and Submit', () => {
    expect(priorityFor('2026-12-04T20:00:00Z', AT)).toBe(90)
    expect(priorityFor('2026-12-07T01:00:00Z', AT)).toBe(50)
    expect(priorityFor('2026-12-20T01:00:00Z', AT)).toBe(20)
    expect([categoryFor(false, true), categoryFor(true, true), categoryFor(false, false)]).toEqual(['attend_submit', 'other', 'other'])
  })
})

describe('when a job is planned again', () => {
  const row = (lastMinsAgo: number, firstMinsAgo = lastMinsAgo) => ({
    first_at: new Date(AT.getTime() - firstMinsAgo * 60_000).toISOString(),
    last_at: new Date(AT.getTime() - lastMinsAgo * 60_000).toISOString(),
  })
  it('waits for the job to go quiet and nobody to be on it', () => {
    expect(readyToPlan(row(QUIET_MS / 60_000 - 1), null, AT)).toBe(false)
    expect(readyToPlan(row(QUIET_MS / 60_000 + 1), null, AT)).toBe(true)
    expect(readyToPlan(row(2), new Date(AT.getTime() - 60_000).toISOString(), AT)).toBe(false)
  })
  it('holds back for someone on the job\'s page only a few minutes, so the card catches up while they work', () => {
    const onPage = new Date(AT.getTime() - 60_000).toISOString()
    expect(readyToPlan(row(2, PRESENT_MAX_MS / 60_000 - 1), onPage, AT)).toBe(false)
    expect(readyToPlan(row(2, PRESENT_MAX_MS / 60_000), onPage, AT)).toBe(true)
  })
  it('plans a busy job anyway after a quarter of an hour', () => {
    expect(readyToPlan(row(0, MAX_WAIT_MS / 60_000), new Date(AT.getTime()).toISOString(), AT)).toBe(true)
  })
})

describe('the briefing', () => {
  const card = (id: string, job: string | null, extra: Record<string, unknown> = {}) => ({
    id, job_id: job, tenant_id: 't1', title: id, description: null, steps: [], status: 'pending', priority: 50, category: 'other',
    source: 'plan', created_at: '2026-12-03T00:00:00Z', updated_at: '2026-12-03T00:00:00Z', breaks_at: null, ...extra,
  }) as never

  it('works out when a card without a plan breaks', () => {
    expect(breaksAt({ breaks_at: null, status: 'failed', priority: 50, created_at: '', updated_at: '' }, AT)).toEqual(AT)
    expect(breaksAt({ breaks_at: null, status: 'pending', priority: 20, created_at: '2026-12-01T00:00:00Z', updated_at: '' }, AT).toISOString()).toBe('2026-12-08T00:00:00.000Z')
  })

  it('goes job by job, soonest to break first, with the job\'s cards together, and lone cards in the same order', () => {
    const jobs = new Map([
      ['j1', { job_number: 'IRC1001', property_address: '1 A St', plan: null }],
      ['j2', { job_number: 'IRC1002', property_address: '2 B St', plan: { summary: 'Under pressure', health: 'pressure' } as never }],
    ])
    const groups = groupBriefing([
      card('j1-later', 'j1', { breaks_at: '2026-12-10T00:00:00Z' }),
      card('lone', null, { breaks_at: '2026-12-06T00:00:00Z' }),
      card('j2-soon', 'j2', { breaks_at: '2026-12-05T00:00:00Z' }),
      card('j1-soonest', 'j1', { breaks_at: '2026-12-04T00:00:00Z' }),
      card('j2-later', 'j2', { breaks_at: '2026-12-09T00:00:00Z' }),
    ], jobs, AT)
    expect(groups.map(g => g.job_number)).toEqual(['IRC1001', 'IRC1002', null])
    expect(groups[0].cards.map(c => c.card_id)).toEqual(['j1-soonest', 'j1-later'])
    expect(groups[0].cards[0].breaks_said).toBe('now')
    expect(groups[1]).toMatchObject({ health: 'pressure', summary: 'Under pressure' })
  })
})
