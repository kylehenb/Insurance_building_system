import { describe, expect, it } from 'vitest'
import { newInspection } from '../checklist'
import { JOB_ITEMS, ROOM_ITEMS } from '../items'
import { PRACTICE } from '../job'
import { catchUp, LIVE_TOOLS, livePrompt, nudge, placePhoto, readValue, runTool, type LiveState } from '../live'
import { passcodeOk } from '../live-access'

function call() {
  let s: LiveState = { inspection: newInspection(), room: null }
  let id = 0
  return {
    get s() { return s },
    get room() { return s.inspection.rooms.find(r => r.id === s.room) },
    use(name: string, args: Record<string, unknown> = {}) { const did = runTool(s, name, args, () => `r${++id}`); s = did.state; return did },
    record(...facts: [string, string][]) { return this.use('record', { facts: facts.map(([item, value]) => ({ item, value })) }) },
  }
}
const item = (id: string) => ROOM_ITEMS.find(i => i.id === id)!

describe('what the live AI is told', () => {
  const prompt = livePrompt(PRACTICE)
  it('never lists what the homeowner shouldn’t hear', () => {
    for (const i of JOB_ITEMS.filter(i => i.onScreenOnly)) expect(prompt).not.toContain(`- ${i.id}:`)
    expect(prompt).toContain('- reading:')
  })
  it('names only tools that exist', () => {
    for (const t of LIVE_TOOLS) expect(String(runTool({ inspection: newInspection(), room: null }, t.name, {}, () => 'x').reply.error)).not.toMatch(/^There is no/)
  })
})

describe('reading what it writes down', () => {
  it.each([
    ['length', '3.6', 3.6], ['length', '3600 mm', 3.6], ['length', '3600', 3.6], ['length', 'about 360cm', 3.6], ['length', '3,600mm', 3.6],
    ['wet-height', '400', 400], ['wet-height', '0.5 m', 500], ['wet-height', '0.5', 500], ['wet-height', '50 cm', 500],
    ['reading', '100%', 100], ['floor', 'Carpet', 'carpet'], ['floor', 'cork tiles', 'cork tiles'], ['condition', 'dry', 'dry'],
    ['surface', 'blistering, stained', ['blistering', 'stained']], ['surface', 'none', []], ['other-side', 'Kitchen', ['Kitchen']],
    ['doors', 'Hallway, Dining (open)', [{ to: 'Hallway', by: 'doorway' }, { to: 'Dining', by: 'open' }]],
  ] as [string, string, unknown][])('%s %s', (id, said, want) => expect(readValue(item(id), said)).toEqual(want))
  it.each([['length', '80 m'], ['length', 'quite long'], ['reading', '140'], ['condition', 'perhaps'], ['wide', 'yes'], ['wall', '']])('sends back %s %s', (id, said) =>
    expect(readValue(item(id), said)).toHaveProperty('error'))
})

describe('the live call', () => {
  it('fills the room in any order, and says what it still needs', () => {
    const c = call()
    c.use('set_room', { name: 'bathroom' })
    const did = c.record(['wet-height', '400'], ['reading', '100'], ['skirting', 'MDF'])
    expect(c.room).toMatchObject({ name: 'Bathroom', condition: 'affected', answers: { 'wet-height': 400, reading: 100, skirting: 'mdf' } })
    expect(did.quiet).toBe(true)
    expect(JSON.stringify(did.reply)).toContain('skirting-damaged')
    expect(JSON.stringify(did.reply)).not.toContain('wet-height (')
  })
  it('adds to a list, and replaces it with none', () => {
    const c = call()
    c.use('set_room', { name: 'Kitchen' })
    c.record(['else', 'cabinets']); c.record(['else', 'ceiling stain'])
    expect(c.room?.answers.else).toEqual(['cabinets', 'ceiling stain'])
    c.record(['else', 'none'])
    expect(c.room?.answers.else).toEqual([])
  })
  it('sends a wrong value back, and keeps the good ones', () => {
    const c = call()
    c.use('set_room', { name: 'Laundry' })
    const did = c.record(['length', '80'], ['ceiling', '2.4'], ['colour', 'blue'])
    expect(did.quiet).toBe(false)
    expect(did.reply.problems).toHaveLength(2)
    expect(c.room?.answers).toEqual({ ceiling: 2.4 })
  })
  it('refuses the private questions', () => {
    const c = call()
    c.record(['cause', 'old shower'], ['met', 'the tenant'])
    expect(c.s.inspection.job.answers).toEqual({ met: 'the tenant' })
    expect(JSON.stringify(c.use('whats_missing').reply)).not.toMatch(/cause|aware/)
  })
  it('mentions what’s left behind on changing rooms, and goes back without doubling up', () => {
    const c = call()
    c.use('set_room', { name: 'Bathroom' })
    const did = c.use('set_room', { name: 'Hallway' })
    expect(did.reply.left_behind).toMatchObject({ room: 'Bathroom' })
    expect(did.quiet).toBe(false)
    c.use('set_room', { name: 'BATHROOM' })
    expect(c.s.inspection.rooms).toHaveLength(2)
  })
  it('files photos', () => {
    const c = call()
    expect(placePhoto(c.s, false)).toEqual({ room: 'job', item: 'front' })
    c.use('set_room', { name: 'Study' })
    expect(placePhoto(c.s, false).item).toBe('wide')
    expect(c.use('take_photo', { item: 'close', shows: 'swollen skirting' }).snap).toEqual({ room: 'r1', item: 'close', shows: 'swollen skirting' })
    expect(c.use('take_photo', { item: 'made-up', shows: 'x' }).snap?.item).toBe('extra')
  })
  it('hands over everything after a dropout, except what’s private', () => {
    const c = call()
    c.use('set_room', { name: 'Bathroom' }); c.record(['length', '3.6'])
    const s = { ...c.s, inspection: { ...c.s.inspection, job: { ...c.s.inspection.job, answers: { cause: 'worn seal', met: 'the owner' } } } }
    expect(catchUp(s)).toMatch(/the owner[\s\S]*Bathroom: .*3\.6 m[\s\S]*They are in: Bathroom/)
    expect(catchUp(s)).not.toContain('worn seal')
    expect(nudge(s, 9)).toContain('Bathroom')
  })
  it('survives nonsense', () => {
    const c = call()
    for (const a of [{}, { facts: 'x' }, { facts: [null, 3, { item: 4 }] }, { name: '' }, { name: 5 }]) for (const t of [...LIVE_TOOLS.map(x => x.name), 'nope']) expect(() => c.use(t, a)).not.toThrow()
  })
  it('needs the right passcode', () => {
    for (const p of [undefined, '', 'letmein', 'a'.repeat(100), 5]) expect(passcodeOk(p)).toBe(false)
  })
})
