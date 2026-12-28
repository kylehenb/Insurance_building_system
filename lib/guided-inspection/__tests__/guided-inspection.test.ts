import { describe, expect, it } from 'vitest'
import { addRoom, answer, answerJob, beforeLeaving, involve, JOB_ITEMS, missing, newInspection, nowhereElse, photo, skip } from '../checklist'
import { floorExtent, needsSpreadCheck, reportsNeeded, wallRepair, type Link, type Wall } from '../rules'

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
    for (const item of JOB_ITEMS) i = answerJob(i, item.id, 'done')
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
    expect(ids(i.rooms[0])).toEqual(['wide', 'width', 'ceiling', 'doors', 'surface', 'other-side', 'skirting', 'floor', 'close'])
  })
  it('adds the checks for what is damaged, and leaves room sizes out for a fence', () => {
    let i = addRoom(newInspection(), 'Side fence', 'f', 'outside')
    i = involve(involve(answer(i, 'f', 'condition', 'affected'), 'f', 'fence'), 'f', 'fence')
    expect(ids(i.rooms[0])).toEqual(['wide', 'close', 'fence-soil', 'fence-corrosion', 'fence-trees', 'fence-cracks', 'fence-size'])
  })
  it('never asks for the cause aloud', () => {
    expect(JOB_ITEMS.find(x => x.id === 'cause')?.onScreenOnly).toBe(true)
  })
  it('asks little of a dry room', () => {
    const i = answer(addRoom(newInspection(), 'Study', 'a'), 'a', 'condition', 'dry')
    expect(ids(i.rooms[0])).toEqual(['wide', 'reading'])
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
