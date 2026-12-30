import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'

// Trades, suppliers and clients by voice (get / add / update / delete_business)
// over lib/directory/businesses.ts, which the Trades and Clients pages use too.

let moneyLevel = 'allowed'
vi.mock('@/lib/permissions/resolve', async importOriginal => ({ ...await importOriginal<object>(), permissionLevel: async () => moneyLevel }))

const { addBusinessTool, deleteBusinessTool, getBusinessTool, updateBusinessTool } = await import('@/lib/mcp/tools/businesses')
const { MCP_TOOLS } = await import('@/lib/mcp/tools')
const { cardTools, isStepTool } = await import('@/lib/actions/propose')
const { validAbn } = await import('@/lib/directory/businesses')

const TRUEFIX = '11111111-1111-4111-8111-111111111111'
const SMITH = '22222222-2222-4222-8222-222222222222'
const CASTLE = '33333333-3333-4333-8333-333333333333'
const OTHERS = '44444444-4444-4444-8444-444444444444'
const ABN = '51824753556'

let tables: Record<string, Row[]>
const ctx = () => ({ supabase: fakeSupabase(tables) as never, tenantId: 't1', userId: 'u1' })
const trade = (id: string) => tables.trades.find(t => t.id === id)!

beforeEach(() => {
  moneyLevel = 'allowed'
  tables = {
    trades: [
      { id: TRUEFIX, tenant_id: 't1', business_name: 'True Fix Plumbing', entity_name: 'TF Holdings Pty Ltd', primary_trade: 'Plumber', trade_specialties: ['Plumber'], primary_contact: 'Dan', contact_email: 'dan@truefix.com.au', contact_mobile: '0412 345 678', abn: ABN, address: '1 Old St', lat: -31.9, lng: 115.8, priority_rank: 50, status: 'active' },
      { id: SMITH, tenant_id: 't1', business_name: 'Smith Roofing', primary_trade: 'Bricklayer', trade_specialties: null, contact_email: 'not-an-email', status: 'active' },
      { id: OTHERS, tenant_id: 't2', business_name: 'Other Company Plumbing', primary_trade: 'Plumber', status: 'active' },
    ],
    clients: [{ id: CASTLE, tenant_id: 't1', name: 'Castle Insurance', client_type: 'insurer', submission_email: 'claims@castle.com.au', bar_amount: 450, builders_margin_pct: 20, status: 'active' }],
    trade_type_sequence: [{ id: 's1', tenant_id: 't1', trade_type: 'Plumber' }, { id: 's2', tenant_id: 't1', trade_type: 'Cabinet Maker' }],
    jobs: [], work_orders: [], trade_bank_changes: [],
  }
})

describe('get_business', () => {
  it('reads out what is on file and what it is on', async () => {
    tables.work_orders = [{ id: 'w1', tenant_id: 't1', trade_id: TRUEFIX }, { id: 'w2', tenant_id: 't1', trade_id: TRUEFIX }]
    const res = await getBusinessTool.run({ name: 'truefix' }, ctx())
    expect(res.isError).toBeFalsy()
    expect(res.text).toContain('mobile: 0412 345 678')
    expect(res.text).toContain('On 2 work orders.')
    expect(res.data).toMatchObject({ business_id: TRUEFIX, kind: 'trade', trades: ['Plumber'] })
  })

  it('asks which when several match, and never sees another company\'s', async () => {
    tables.trades.push({ id: 'x', tenant_id: 't1', business_name: 'Ace Plumbing', status: 'active' })
    const res = await getBusinessTool.run({ name: 'plumbing' }, ctx())
    expect(res.isError).toBe(true)
    expect((res.data!.matches as Row[]).map(m => m.name)).toEqual(expect.arrayContaining(['True Fix Plumbing', 'Ace Plumbing']))
    expect(res.text).not.toContain('Other Company')
    expect((await getBusinessTool.run({ business_id: OTHERS }, ctx())).isError).toBe(true)
  })

  it('gives fees only to people who may see amounts', async () => {
    expect((await getBusinessTool.run({ name: 'Castle' }, ctx())).text).toContain('450')
    moneyLevel = 'blocked'
    const res = await getBusinessTool.run({ name: 'Castle' }, ctx())
    expect(JSON.stringify(res)).not.toMatch(/450|margin/)
  })
})

describe('add_business', () => {
  it('adds a trade with the pages\' defaults and the office\'s spelling of the trade', async () => {
    const res = await addBusinessTool.run({ kind: 'trade', name: 'Kitchen Co', trades: ['cabinetmaker', 'plumber'], email: 'Hi@Kitchen.co', mobile: '0400 111 222' }, ctx())
    expect(res.isError).toBeFalsy()
    expect(tables.trades.at(-1)).toMatchObject({
      tenant_id: 't1', business_name: 'Kitchen Co', trade_specialties: ['Cabinet Maker', 'Plumber'], primary_trade: 'Cabinet Maker',
      contact_email: 'hi@kitchen.co', priority_rank: 3, status: 'active', availability: 'maintain_capacity',
    })
  })

  it('adds a supplier as a material supplier, and a client', async () => {
    expect((await addBusinessTool.run({ kind: 'supplier', name: 'Tile Shop' }, ctx())).text).toContain('no email or phone number yet')
    expect(tables.trades.at(-1)).toMatchObject({ business_name: 'Tile Shop', primary_trade: 'Material Supplier' })
    await addBusinessTool.run({ kind: 'client', name: 'Strata Group', client_type: 'other', phone: '9200 1234' }, ctx())
    expect(tables.clients.at(-1)).toMatchObject({ name: 'Strata Group', client_type: 'other', contact_phone: '9200 1234', kpi_contact_hours: 2 })
  })

  it('refuses a likely duplicate by name, ABN or email until told it is another', async () => {
    const before = tables.trades.length
    for (const same of [{ name: 'TrueFix Plumbing Pty Ltd' }, { name: 'New', abn: ABN }, { name: 'New', email: 'DAN@truefix.com.au' }]) {
      const res = await addBusinessTool.run({ kind: 'trade', trades: ['Plumber'], ...same }, ctx())
      expect(res.isError).toBe(true)
      expect(res.text).toContain('True Fix Plumbing is already there')
    }
    expect(tables.trades).toHaveLength(before)
    expect((await addBusinessTool.run({ kind: 'trade', trades: ['Plumber'], name: 'True Fix Plumbing', add_anyway: true }, ctx())).isError).toBeFalsy()
    expect(tables.trades).toHaveLength(before + 1)
  })

  it('refuses missing or wrong details and adds nothing', async () => {
    const before = [tables.trades.length, tables.clients.length]
    for (const bad of [
      { kind: 'trade', name: 'A Co' }, { kind: 'client', name: 'A Co' }, { kind: 'trade', name: ' ', trades: ['Plumber'] },
      { kind: 'trade', name: 'A Co', trades: ['Wizard'] }, { kind: 'supplier', name: 'A Co', abn: '12345678901' },
      { kind: 'supplier', name: 'A Co', email: 'nope' }, { kind: 'supplier', name: 'A Co', phone: '0400 111 222' },
    ]) expect((await addBusinessTool.run(bad, ctx())).isError, JSON.stringify(bad)).toBe(true)
    expect([tables.trades.length, tables.clients.length]).toEqual(before)
  })
})

describe('update_business', () => {
  it('sets and clears a trade\'s accounts email, which a client has not got', async () => {
    await updateBusinessTool.run({ name: 'True Fix Plumbing', accounts_email: 'Accounts@TrueFix.com.au' }, ctx())
    expect(trade(TRUEFIX)).toMatchObject({ accounts_email: 'accounts@truefix.com.au', contact_email: 'dan@truefix.com.au' })
    await updateBusinessTool.run({ name: 'True Fix Plumbing', clear: ['accounts_email'] }, ctx())
    expect(trade(TRUEFIX).accounts_email).toBeNull()
    expect((await updateBusinessTool.run({ name: 'Castle', accounts_email: 'a@b.com' }, ctx())).isError).toBe(true)
  })

  it('changes only what is given and says from and to', async () => {
    const res = await updateBusinessTool.run({ name: 'True Fix Plumbing', mobile: '0499 000 111', address: '2 New St', clear: ['contact_person'] }, ctx())
    expect(res.text).toContain('mobile from 0412 345 678 to 0499 000 111')
    expect(trade(TRUEFIX)).toMatchObject({ contact_mobile: '0499 000 111', address: '2 New St', primary_contact: null, lat: null, lng: null, contact_email: 'dan@truefix.com.au', priority_rank: 50 })
  })

  it('warns to use the old number when bank details are waiting', async () => {
    tables.trade_bank_changes = [{ id: 'b1', tenant_id: 't1', trade_id: TRUEFIX, status: 'pending' }]
    expect((await updateBusinessTool.run({ name: 'True Fix', mobile: '0499 000 111' }, ctx())).text).toMatch(/Warning: Bank details.*0412 345 678/)
    expect((await updateBusinessTool.run({ name: 'True Fix', notes: 'Good' }, ctx())).text).not.toContain('Warning')
  })

  it('renames a client and says which jobs keep the old name', async () => {
    tables.jobs = [{ id: 'j1', tenant_id: 't1', insurer: 'Castle Insurance' }]
    const res = await updateBusinessTool.run({ name: 'Castle', new_name: 'Castle General' }, ctx())
    expect(tables.clients[0].name).toBe('Castle General')
    expect(res.text).toContain('1 job still says "Castle Insurance"')
  })

  it('leaves an old value that would not pass today alone, and keeps the primary trade in step', async () => {
    expect((await updateBusinessTool.run({ name: 'Smith Roofing', email: 'not-an-email', trades: ['Cabinet Maker', 'Bricklayer'] }, ctx())).isError).toBeFalsy()
    expect(trade(SMITH)).toMatchObject({ primary_trade: 'Cabinet Maker', trade_specialties: ['Cabinet Maker', 'Bricklayer'], contact_email: 'not-an-email' })
  })

  it('refuses bad changes, blank names, another kind\'s fields and fees for people who may not see them', async () => {
    const before = JSON.stringify(tables)
    for (const bad of [{ name: 'True Fix' }, { name: 'True Fix', email: 'x' }, { name: 'True Fix', new_name: '' }, { name: 'True Fix', phone: '0400 111 222' }, { name: 'Nobody', notes: 'x' }, { name: 'True Fix', clear: ['status'] }]) {
      expect((await updateBusinessTool.run(bad, ctx())).isError, JSON.stringify(bad)).toBe(true)
    }
    moneyLevel = 'blocked'
    expect((await updateBusinessTool.run({ name: 'Castle', building_report_fee: 500 }, ctx())).isError).toBe(true)
    expect(JSON.stringify(tables)).toBe(before)
  })
})

describe('delete_business', () => {
  it('deletes one that is on nothing, keeping its details in the result', async () => {
    const res = await deleteBusinessTool.run({ business_id: TRUEFIX, name: 'True Fix Plumbing' }, ctx())
    expect(res.text).toContain('dan@truefix.com.au')
    expect(tables.trades.some(t => t.id === TRUEFIX)).toBe(false)
  })

  it('refuses one that is on records, the wrong name, or another company\'s', async () => {
    tables.work_orders = [{ id: 'w1', tenant_id: 't1', trade_id: TRUEFIX }]
    tables.jobs = [{ id: 'j1', tenant_id: 't1', client_id: CASTLE }]
    expect((await deleteBusinessTool.run({ business_id: TRUEFIX, name: 'True Fix Plumbing' }, ctx())).text).toMatch(/1 work order.*inactive/)
    expect((await deleteBusinessTool.run({ business_id: CASTLE, name: 'Castle Insurance' }, ctx())).text).toContain('1 job')
    expect((await deleteBusinessTool.run({ business_id: SMITH, name: 'True Fix Plumbing' }, ctx())).isError).toBe(true)
    expect((await deleteBusinessTool.run({ business_id: OTHERS, name: 'Other Company Plumbing' }, ctx())).isError).toBe(true)
    expect([tables.trades.length, tables.clients.length]).toEqual([3, 1])
  })
})

it('checks ABNs by their check digits', () => {
  expect(validAbn('51 824 753 556')).toBe(true)
  expect(validAbn('51 824 753 557')).toBe(false)
})

it('needs the pages\' permissions, and is never a card\'s step', () => {
  const tool = (n: string) => MCP_TOOLS.find(t => t.name === n)!
  expect([tool('add_business').permission, tool('update_business').permission, tool('delete_business').permission]).toEqual(['jobs.edit', 'jobs.edit', 'records.delete'])
  for (const n of ['add_business', 'update_business', 'delete_business']) {
    expect(isStepTool(tool(n))).toBe(false)
    expect(cardTools(MCP_TOOLS, 'email', true).map(t => t.name)).not.toContain(n)
  }
})
