import { describe, expect, it } from 'vitest'
import { addRoom, answer, beforeLeaving, missing, newInspection, nowhereElse, photo, skip } from '../checklist'
import { floorExtent, needsSpreadCheck, wallRepair, type Link, type Wall } from '../rules'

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
    ['needs paint, almost dry', { ...brick, reading: 30, painting: true }, 'ask'],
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
    expect(floorExtent('solid timber', ['kitchen'], links, false).ask).toBe('The timber can’t be matched')
  })
})
