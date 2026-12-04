import { describe, it, expect } from 'vitest'
import { nextSendTime, readWindow, DEFAULT_WEEKDAY, DEFAULT_WEEKEND, type SendHours } from '../send-hours'

// Perth send hours: weekdays 6:30am-7pm, weekends and public holidays 8am-4pm
const HOURS: SendHours = { on: true, weekday: DEFAULT_WEEKDAY, weekend: DEFAULT_WEEKEND, holidays: new Set(['2026-12-25']) }
const perth = (local: string) => new Date(`${local}:00+08:00`)
const said = (d: Date | null) => d && new Date(d.getTime() + 8 * 3_600_000).toISOString().slice(0, 16)

describe('send hours', () => {
  it('sends straight away within hours', () => {
    expect(nextSendTime(perth('2026-12-07T06:30'), HOURS)).toBeNull() // Mon
    expect(nextSendTime(perth('2026-12-07T18:59'), HOURS)).toBeNull()
    expect(nextSendTime(perth('2026-12-05T12:00'), HOURS)).toBeNull() // Sat
  })

  it('holds a weekday email sent too early or too late', () => {
    expect(said(nextSendTime(perth('2026-12-07T05:10'), HOURS))).toBe('2026-12-07T06:30')
    expect(said(nextSendTime(perth('2026-12-07T19:00'), HOURS))).toBe('2026-12-08T06:30')
  })

  it('holds a Friday night email to Saturday 8am, and Sunday evening to Monday 6:30', () => {
    expect(said(nextSendTime(perth('2026-12-04T21:00'), HOURS))).toBe('2026-12-05T08:00')
    expect(said(nextSendTime(perth('2026-12-06T16:30'), HOURS))).toBe('2026-12-07T06:30')
  })

  it('keeps weekend hours on a public holiday', () => {
    expect(said(nextSendTime(perth('2026-12-25T07:00'), HOURS))).toBe('2026-12-25T08:00')
    expect(said(nextSendTime(perth('2026-12-24T22:00'), HOURS))).toBe('2026-12-25T08:00')
  })

  it('never holds with the hold off', () => {
    expect(nextSendTime(perth('2026-12-07T02:00'), { ...HOURS, on: false })).toBeNull()
  })

  it('reads a window, falling back on nonsense', () => {
    expect(readWindow('07:00-17:30', DEFAULT_WEEKDAY)).toEqual({ start: '07:00', end: '17:30' })
    expect(readWindow('19:00-07:00', DEFAULT_WEEKDAY)).toBe(DEFAULT_WEEKDAY)
    expect(readWindow(null, DEFAULT_WEEKEND)).toBe(DEFAULT_WEEKEND)
  })
})
