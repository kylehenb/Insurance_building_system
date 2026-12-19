import { describe, it, expect } from 'vitest'
import { phonePage } from '../routes'

// Which phone page a full-site link opens as on a phone (§29)

const p = (path: string, q = '') => phonePage(path, new URLSearchParams(q))

describe('phonePage', () => {
  it('sends the main pages to their phone pages', () => {
    expect(p('/dashboard')).toBe('/m/actions')
    expect(p('/dashboard/jobs')).toBe('/m/jobs')
    expect(p('/dashboard/jobs/0d6f1c1e-1111-4a2b-9c3d-123456789abc')).toBe('/m/jobs/0d6f1c1e-1111-4a2b-9c3d-123456789abc')
    expect(p('/dashboard/bills')).toBe('/m/bills')
    expect(p('/dashboard/calendar')).toBe('/m/schedule')
    expect(p('/dashboard/bills/runs')).toBe('/m/bills/runs')
    expect(p('/dashboard/bills/auto')).toBe('/m/bills/auto')
    expect(p('/dashboard/bills/statements')).toBe('/m/bills/statements')
    expect(p('/dashboard/bills/runs/0d6f1c1e-1111-4a2b-9c3d-123456789abc')).toBe('/m/bills/runs/0d6f1c1e-1111-4a2b-9c3d-123456789abc')
  })

  it('opens one order or bill named in the link', () => {
    expect(p('/dashboard/insurer-orders', 'open=o1')).toBe('/m/insurer-orders/o1')
    expect(p('/dashboard/bills', 'open=b1')).toBe('/m/bills/b1')
  })

  it('leaves links with anything else in them, and pages with no phone version, on the full site', () => {
    expect(p('/dashboard', 'thread=abc')).toBeNull()
    expect(p('/dashboard/jobs/0d6f1c1e-1111-4a2b-9c3d-123456789abc', 'tab=quotes')).toBeNull()
    expect(p('/dashboard/jobs/0d6f1c1e-1111-4a2b-9c3d-123456789abc/quotes')).toBeNull()
    expect(p('/dashboard/mail')).toBeNull()
    expect(p('/dashboard/settings/users')).toBeNull()
    expect(p('/dashboard/insurer-orders')).toBeNull()
  })
})
