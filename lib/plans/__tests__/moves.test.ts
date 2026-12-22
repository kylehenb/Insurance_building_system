import { describe, it, expect } from 'vitest'
import { lookAfter, moveLine, nextQuietLook, overdue, readMove } from '../moves'

// Whose move it is: ours with a card, theirs with a day, or parked — never none of them.

const AT = new Date('2026-12-22T01:00:00Z')
const repair = { hasCard: false, phase: 'in_repair', step: 'book_trades', at: AT }
const painter = { who: 'Pearl', what: 'a start date', by: '2026-12-24', about: 'other' }

describe('whose move it is', () => {
  it('is ours with a card, keeping who else is waited on', () => {
    const m = readMove({ blocker: 'Castle\'s question', waiting: [painter] }, { ...repair, hasCard: true })!
    expect(m).toMatchObject({ turn: 'ours', waiting: [{ who: 'Pearl', by: '2026-12-24T00:00:00.000Z' }] })
    expect(moveLine(m)).toMatch(/^Our move: Castle's question \(also waiting on Pearl: a start date, by Thu,? 24 Dec\)$/)
    // The painter's day still brings the job back
    expect(lookAfter(m, '2026-12-30T00:00:00.000Z', repair)).toBe('2026-12-24T00:00:00.000Z')
  })

  it('is theirs until the day, always with one', () => {
    const m = readMove({ waiting: [{ who: 'Sparky', what: 'the invoice', about: 'other' }, painter] }, repair)!
    expect(m.turn).toBe('theirs')
    expect(m.waiting.map(w => [w.who, w.by])).toEqual([['Pearl', '2026-12-24T00:00:00.000Z'], ['Sparky', '2026-12-25T01:00:00.000Z']])
    expect(overdue(m, AT)).toEqual([])
    expect(overdue(m, new Date('2026-12-24T00:00:00Z')).map(w => w.who)).toEqual(['Pearl'])
    expect(nextQuietLook(m, AT, 7 * 86_400_000)).toBe('2026-12-24T00:00:00.000Z')
  })

  it('never sets a day to chase a decision, payment or signature: parked', () => {
    const castle = { waiting: [{ who: 'Castle', what: 'a decision', by: '2026-12-24', about: 'quote_decision' }] }
    const m = readMove(castle, { ...repair, phase: 'awaiting_decision', step: 'waiting_on_insurer' })!
    expect(m).toMatchObject({ turn: 'parked', parked_for: 'quote_decision', waiting: [] })
    expect(lookAfter(m, '2026-12-30T00:00:00.000Z', { phase: 'awaiting_decision', step: null, at: AT })).toBeNull()
    // The records say it's somewhere else: raised again in two weeks, not left for good
    expect(lookAfter(readMove(castle, repair)!, '2026-12-30T00:00:00.000Z', repair)).toBe('2027-01-05T01:00:00.000Z')
  })

  it('comes back in two weeks when the owner left it, and is not said when nothing is', () => {
    const m = readMove({ parked_for: 'owner_said' }, repair)!
    expect(lookAfter(m, '2026-12-23T00:00:00.000Z', repair)).toBe('2027-01-05T01:00:00.000Z')
    expect(readMove({}, repair)).toBeNull()
    expect(readMove({}, { ...repair, phase: 'finished' })).toMatchObject({ turn: 'parked', parked_for: 'payment' })
  })
})
