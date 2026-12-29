import { describe, expect, it } from 'vitest'
import { addRoom, answer, beforeLeaving, itemsFor, missing, newInspection, nextRooms, noPhoto, nowhereElse, photo, removeRoom, reportsFor, skip, written, type Inspection } from '../checklist'
import { EXTRA_ITEMS } from '../extras'
import { JOB_ITEMS, OUTSIDE_ITEMS, readNumber, ROOM_ITEMS, showValue, warnings, type Input } from '../items'
import { floorExtent, needsSpreadCheck, reportsNeeded, wallRepair, type Link, type Wall } from '../rules'

const finishJob = (i: Inspection): Inspection => {
  for (let left = missing(i.job); left.length; left = missing(i.job)) i = left[0].kind === 'photo' ? photo(i, 'job', left[0].id) : answer(i, 'job', left[0].id, 'x')
  return i
}
const ids = (r: Parameters<typeof missing>[0]) => missing(r).map(i => i.id)

describe('rooms as you go', () => {
  it('starts with none and takes another at the door', () => {
    let i = newInspection()
    expect(beforeLeaving(i)).toMatchObject({ gaps: [], askAnywhereElse: true, ready: false })
    i = addRoom(i, 'Laundry', 'a')
    i = answer(i, 'a', 'condition', 'dry')
    i = photo(i, 'a', 'wide')
    i = answer(i, 'a', 'reading', 0)
    i = nowhereElse(i)
    expect(beforeLeaving(i)).toMatchObject({ ready: false, gaps: [] })
    i = finishJob(i)
    expect(beforeLeaving(i).ready).toBe(true)
    // "Oh, and the bedroom…"
    i = addRoom(i, 'Bedroom', 'b')
    expect(beforeLeaving(i)).toMatchObject({ askAnywhereElse: true, ready: false })
    expect(beforeLeaving(i).gaps.map(g => g.room.name)).toEqual(['Bedroom'])
    expect(addRoom(i, 'bedroom', 'c').rooms.at(-1)?.name).toBe('bedroom 2')
  })
  it('takes answers in any order and lists only what is left', () => {
    let i = addRoom(newInspection(), 'Bathroom', 'a')
    for (const [k, v] of [['reading', 100], ['wet-length', 2], ['wet-height', 400], ['wall', 'brick'], ['length', 3], ['condition', 'affected']] as const) i = answer(i, 'a', k, v)
    i = skip(i, 'a', 'wide-back', 'Too small to stand in')
    // Measured already, so no false-reading check
    expect(ids(i.rooms[0])).toEqual(['wide', 'width', 'ceiling', 'doors', 'meter', 'surface', 'other-side', 'skirting', 'floor', 'floor-damaged', 'else', 'close'])
  })
  it('adds the checks for what is damaged, and leaves room sizes out for a fence', () => {
    const i = addRoom(newInspection(), 'Fence', 'f', 'outside')
    expect(ids(i.rooms[0])).toEqual(['wide', 'close', 'damage', ...EXTRA_ITEMS.fence.map(x => x.id)])
    let r = answer(addRoom(newInspection(), 'Kitchen', 'k'), 'k', 'condition', 'affected')
    r = answer(answer(r, 'k', 'else', ['cabinets', 'the clock']), 'k', 'floor-damaged', 'yes')
    expect(ids(r.rooms[0])).toEqual(expect.arrayContaining(['cabinet-top', 'floor-links', 'furniture']))
    // Changing the answer takes them away again
    r = answer(answer(r, 'k', 'else', []), 'k', 'condition', 'dry')
    expect(ids(r.rooms[0])).toEqual(['wide', 'reading'])
  })
  it('asks for a skipped or deleted thing again only when it should', () => {
    let i = addRoom(newInspection(), 'Study', 'a')
    i = skip(i, 'a', 'wide', 'Can’t get to it')
    expect(ids(i.rooms[0])).not.toContain('wide')
    i = photo(i, 'a', 'wide')
    expect(i.rooms[0].skipped).toEqual({})
    expect(ids(noPhoto(i, 'a', 'wide').rooms[0])).toContain('wide')
  })
  it('forgets a room added by mistake without asking "anywhere else?" again', () => {
    const i = nowhereElse(addRoom(addRoom(newInspection(), 'Study', 'a'), 'Robe', 'b'))
    expect(beforeLeaving(removeRoom(i, 'b')).askAnywhereElse).toBe(false)
  })
  it('suggests the rooms the doorways lead to', () => {
    const i = answer(addRoom(newInspection(), 'Kitchen', 'a'), 'a', 'doors', [{ to: 'Hallway', by: 'doorway' }, { to: 'Kitchen', by: 'open' }])
    expect(nextRooms(i)).toEqual(['Hallway'])
  })
  it('never asks for the cause aloud', () => {
    expect(JOB_ITEMS.find(x => x.id === 'cause')?.onScreenOnly).toBe(true)
  })
  it('asks little of a dry room', () => {
    const i = answer(addRoom(newInspection(), 'Study', 'a'), 'a', 'condition', 'dry')
    expect(ids(i.rooms[0])).toEqual(['wide', 'reading'])
  })
})

describe('questions and answers', () => {
  const all = [...ROOM_ITEMS, ...OUTSIDE_ITEMS, ...JOB_ITEMS, ...Object.values(EXTRA_ITEMS).flat()]
  it('has one id per question in each place', () => {
    for (const list of [JOB_ITEMS, [...ROOM_ITEMS, ...Object.values(EXTRA_ITEMS).flat()]]) expect(new Set(list.map(x => x.id)).size).toBe(list.length)
  })
  it('keeps what the homeowner should not hear on the screen', () => {
    expect(all.filter(x => x.onScreenOnly).map(x => x.id)).toEqual(['event', 'other-defects', 'cause', 'over-time', 'aware'])
  })
  it('reads typed sizes, millimetres too, and refuses nonsense', () => {
    const m = { type: 'number', unit: 'm', min: 0.4, max: 25 } as Extract<Input, { type: 'number' }>
    expect(['3.6', '3,6', '3600', '.9', '36', '', 'x', '3.6.1', '-2'].map(t => readNumber(t, m))).toEqual([3.6, 3.6, 3.6, 0.9, null, null, null, null, null])
  })
  it('shows answers in words', () => {
    const by = (id: string) => all.find(x => x.id === id)!
    expect(showValue(by('length'), 3.6)).toBe('3.6 m')
    expect(showValue(by('reading'), 70)).toBe('70%')
    expect(showValue(by('wall'), 'brick')).toBe('Plastered brick')
    expect(showValue(by('surface'), [])).toBe('None')
    expect(showValue(by('else'), ['cabinets', 'the clock'])).toBe('Cabinets, the clock')
    expect(showValue(by('doors'), [{ to: 'Hallway', by: 'doorway' }])).toBe('Hallway (doorway)')
    expect(warnings(by('safety'), ['ceiling', 'dog'])).toHaveLength(2)
  })
  it('asks only about the event that happened', () => {
    const i = answer(newInspection(), 'job', 'event', 'pipe')
    const now = itemsFor(i.job).map(x => x.id)
    expect(now).toContain('pipe-openings')
    expect(now).not.toContain('hose-part')
  })
  it('turns the answers into the reports to arrange, and into writing', () => {
    let i = newInspection()
    for (const [k, v] of [['leak', 'concealed'], ['storeys', '2'], ['roof-check', 'found'], ['electrical', 'none']] as const) i = answer(i, 'job', k, v)
    expect(reportsFor(i).map(r => r.report)).toEqual(['leak detection', 'roof'])
    i = skip(answer(addRoom(i, 'Study', 'a'), 'a', 'reading', 0), 'a', 'wide', 'Not safe')
    const text = written(i, 'Practice', () => 2)
    expect(text).toContain('STUDY\nWide photo: left out (Not safe)\nMeter reading: 0%\nPhotos: 2\nNot done: Anything wet or damaged?')
    expect(text).toContain('leak detection: The leak is concealed')
  })
})

describe('false readings', () => {
  it('checks a high spot once, and not when the area is measured or it reads dry', () => {
    expect(needsSpreadCheck({ reading: 100, lengthM: null, heightMm: null })).toBe(true)
    expect(needsSpreadCheck({ reading: 100, lengthM: 0.1, heightMm: 100 })).toBe(true)
    expect(needsSpreadCheck({ reading: 100, lengthM: 2, heightMm: 300 })).toBe(false)
    expect(needsSpreadCheck({ reading: 0, lengthM: null, heightMm: null })).toBe(false)
  })
})

describe('walls', () => {
  const brick: Wall = { type: 'brick', reading: 100, areaM2: 1, damaged: false, painting: false }
  const board: Wall = { ...brick, type: 'plasterboard' }
  it.each<[string, Wall, string]>([
    ['small, wet, undamaged', brick, 'leave'],
    ['exactly 3 m²', { ...brick, areaM2: 3 }, 'leave'],
    ['over 3 m²', { ...brick, areaM2: 3.1 }, 'strip'],
    ['blistering', { ...brick, damaged: true }, 'strip'],
    ['small, but the skirting is coming off so it needs paint', { ...brick, painting: true }, 'strip'],
    ['needs paint but dry', { ...brick, reading: 0, painting: true }, 'leave'],
    ['needs paint, almost dry', { ...brick, reading: 30, painting: true }, 'leave'],
    ['damaged but dry', { ...brick, reading: 0, damaged: true }, 'strip'],
    ['plasterboard that only ever got to 30%', { ...board, reading: 30 }, 'leave'],
    ['plasterboard at 30% that has read higher', { ...board, reading: 30, wasHigher: true }, 'ask'],
    ['already stripped', { ...brick, alreadyStripped: true, damaged: true }, 'replaster'],
    ['told to strip', { ...brick, instruction: 'strip' }, 'strip'],
    ['not measured', { ...brick, areaM2: null }, 'ask'],
    ['no reading', { ...brick, reading: null }, 'ask'],
    ['wet plasterboard, any size', { ...board, areaM2: 0.2 }, 'cut out'],
    ['wet plasterboard, told not to', { ...board, instruction: 'leave' }, 'leave'],
    ['dry plasterboard', { ...board, reading: 0 }, 'leave'],
  ])('%s', (_, wall, action) => expect(wallRepair(wall).action).toBe(action))
})

describe('floors', () => {
  const links: Link[] = [
    { from: 'kitchen', to: 'living', by: 'open' },
    { from: 'living', to: 'dining', by: 'open' },
    { from: 'living', to: 'passage', by: 'doorway' },
    { from: 'passage', to: 'bedroom', by: 'doorway' },
    { from: 'living', to: 'stairs', by: 'stairs' },
  ]
  it('does all of an open plan and stops at doorways and stairs', () => {
    const f = floorExtent('hybrid', ['kitchen'], links)
    expect(f.replace.sort()).toEqual(['dining', 'kitchen', 'living'])
    expect(f.cutOffs.map(l => l.to)).toEqual(['passage', 'stairs'])
  })
  it('includes a passage that is open to it', () => {
    expect(floorExtent('carpet', ['living'], [{ from: 'living', to: 'passage', by: 'open' }]).replace).toEqual(['living', 'passage'])
  })
  it('replaces a section of solid timber and sands through doorways, not stairs', () => {
    const f = floorExtent('solid timber', ['kitchen'], links, true)
    expect(f.replace).toEqual(['kitchen'])
    expect(f.sand.sort()).toEqual(['bedroom', 'dining', 'kitchen', 'living', 'passage'])
    expect(f.cutOffs.map(l => l.to)).toEqual(['stairs'])
    expect(f.ask).toBeNull()
    const none = floorExtent('solid timber', ['kitchen'], links, false)
    expect(none.replace).toEqual(none.sand)
    expect(none.ask).toContain('floorer')
  })
})

describe('specialist reports', () => {
  const needed = (f: Parameters<typeof reportsNeeded>[0]) => reportsNeeded(f).map(r => r.report)
  it('leak detection for every concealed leak, never for a visible one', () => {
    expect(needed({ leak: 'concealed' })).toEqual(['leak detection'])
    expect(needed({ leak: 'visible' })).toEqual([])
  })
  it('electrical only when it is not obvious', () => {
    expect(needed({ electrical: { obvious: false } })).toEqual(['electrical'])
    expect(needed({ electrical: { obvious: true } })).toEqual([])
  })
  it('roof for every two storey, and one storey when it cannot be found or reached', () => {
    const roof = { storeys: 1, leakFound: true, safeToAccess: true }
    expect(needed({ roof })).toEqual([])
    expect(needed({ roof: { ...roof, storeys: 2 } })).toEqual(['roof'])
    expect(needed({ roof: { ...roof, leakFound: false } })).toEqual(['roof'])
    expect(needed({ roof: { ...roof, safeToAccess: false } })).toEqual(['roof'])
  })
  it('whatever the insurer asked for', () => {
    expect(reportsNeeded({ leak: 'visible', requested: ['leak detection'] })).toEqual([{ report: 'leak detection', why: 'The insurer asked for it' }])
  })
})
