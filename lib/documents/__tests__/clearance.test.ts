import { describe, it, expect } from 'vitest'
import { clearanceCall, clearanceContactMethod, clearanceQuoteId, formatClearanceDate, formatClearanceTime } from '../clearance'

// The clearance certificate's call details: what's given, in the
// certificate's wording, and today / now / a phone call / the user otherwise.

describe('clearance certificate wording', () => {
  it('writes ISO dates out and keeps any other text', () => {
    expect(formatClearanceDate('2026-12-20')).toBe('20 December 2026')
    expect(formatClearanceDate('2026-03-05')).toBe('5 March 2026')
    expect(formatClearanceDate(' 20 December 2026 ')).toBe('20 December 2026')
  })

  it('writes times as h:mm AM/PM', () => {
    expect(formatClearanceTime('15:05')).toBe('3:05 PM')
    expect(formatClearanceTime('09:30')).toBe('9:30 AM')
    expect(formatClearanceTime('00:10')).toBe('12:10 AM')
    expect(formatClearanceTime('3pm')).toBe('3:00 PM')
    expect(formatClearanceTime('12:15 am')).toBe('12:15 AM')
    expect(formatClearanceTime('11.45 a.m.')).toBe('11:45 AM')
    expect(formatClearanceTime('mid-morning')).toBe('mid-morning')
    expect(formatClearanceTime('15')).toBe('15')
  })

  it('words the contact method as the certificate does', () => {
    expect(clearanceContactMethod('phone')).toBe('Phone call')
    expect(clearanceContactMethod('rang them')).toBe('Phone call')
    expect(clearanceContactMethod('SMS')).toBe('Text message')
    expect(clearanceContactMethod('e-mail')).toBe('Email')
    expect(clearanceContactMethod('on site')).toBe('In person')
    expect(clearanceContactMethod('email')).toBe('Email')
    expect(clearanceContactMethod('Carrier pigeon')).toBe('Carrier pigeon')
  })
})

describe('clearanceCall', () => {
  const now = new Date('2026-12-20T07:30:00Z') // 3:30 PM in Perth

  it('fills in what was left out and says so', () => {
    const { call, defaulted } = clearanceCall({}, { now, completedBy: 'Kyle Bindon' })
    expect(call).toEqual({ date: '20 December 2026', time: '3:30 PM', method: 'Phone call', completedBy: 'Kyle Bindon' })
    expect(defaulted).toEqual(['date', 'time', 'method', 'completedBy'])
  })

  it('keeps what was given, tidied', () => {
    const { call, defaulted } = clearanceCall(
      { date: '2026-12-18', time: '10:15', method: 'email', completedBy: ' Sam ' },
      { now, completedBy: 'Kyle Bindon' },
    )
    expect(call).toEqual({ date: '18 December 2026', time: '10:15 AM', method: 'Email', completedBy: 'Sam' })
    expect(defaulted).toEqual([])
  })

  it('treats blank values as left out', () => {
    const { defaulted } = clearanceCall({ date: '  ', time: null }, { now })
    expect(defaulted).toEqual(['date', 'time', 'method', 'completedBy'])
  })
})

describe('clearanceQuoteId', () => {
  type Row = Record<string, unknown>
  const ctxWith = (rows: Row[]) => {
    const b: Record<string, unknown> = {
      select: () => b, eq: () => b,
      order: async () => ({ data: rows, error: null }),
    }
    return { supabase: { from: () => b } as never, tenantId: 't1' }
  }

  it('prefers the current approved quote, then the newest that was not rejected', async () => {
    // newest first, as the query orders them
    expect(await clearanceQuoteId(ctxWith([
      { id: 'q3', status: 'draft', is_active_version: true },
      { id: 'q2', status: 'approved', is_active_version: true },
      { id: 'q1', status: 'approved', is_active_version: false },
    ]), 'j1')).toBe('q2')
    expect(await clearanceQuoteId(ctxWith([
      { id: 'q3', status: 'rejected', is_active_version: true },
      { id: 'q2', status: 'sent', is_active_version: true },
    ]), 'j1')).toBe('q2')
    expect(await clearanceQuoteId(ctxWith([{ id: 'q3', status: 'rejected', is_active_version: true }]), 'j1')).toBe('q3')
    expect(await clearanceQuoteId(ctxWith([]), 'j1')).toBeNull()
  })
})
