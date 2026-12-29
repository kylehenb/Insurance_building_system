import { describe, expect, it } from 'vitest'
import { newInspection } from '../checklist'
import { allLines, happened, newGuide, still, type Did, type Guide, type Happened } from '../guide'
import { readTyped, understand } from '../talk'

/** A call, typed instead of spoken: the same reading and the same guide. */
function call() {
  let g: Guide = newGuide(newInspection(), 0)
  let now = 0
  let id = 0
  const every: string[] = []
  const on = (e: Happened): Did => {
    const did = happened(g, e, now, () => `r${++id}`)
    g = did.guide
    every.push(...did.say)
    return did
  }
  const c = {
    get g() { return g },
    get room() { return g.inspection.rooms.find(r => r.id === g.room) },
    every,
    start: () => on({ type: 'start' }),
    say: (text: string) => { now += 1000; return on({ type: 'heard', heard: readTyped(text, g.asked), raw: text }) },
    snap: (closeUp = false) => { now += 1000; return on({ type: 'photo', closeUp }) },
    /** Nobody says anything until it does. */
    quiet: (ms = 60000) => {
      for (let t = 0; t < ms; t += 500) { now += 500; const did = on({ type: 'tick' }); if (did.say.length) return { ...did, after: t + 500 } }
      return { say: [] as string[], after: ms }
    },
  }
  return c
}
function inRoom() {
  const c = call()
  c.start(); c.say("it's safe"); c.snap(); c.say('the plumber said a pipe burst on tuesday'); c.quiet()
  c.say("I'm in the bathroom")
  return c
}

describe('reading what is said', () => {
  const read = (t: string, asked?: string) => readTyped(t, asked).map(h => ('value' in h ? `${'item' in h ? h.item : h.type}=${h.value}` : h.type + ('to' in h ? `=${h.to}` : 'name' in h ? `=${h.name}` : 'item' in h ? `=${h.item}` : 'say' in h ? `=${h.say}` : '')))
  it.each([
    ['left wall 3.6, wall ahead 2.4 and the ceiling is 2.7', ['length=3.6', 'width=2.4', 'ceiling=2.7']],
    ['the room is 3.2 by 2.8', ['length=3.2', 'width=2.8']],
    ['the wet patch is about 1.5 metres long and 400 high', ['wet-length=1.5', 'wet-height=400']],
    ['moisture reading is 100%', ['reading=100']],
    ["skirting's damaged, it's MDF skirting", ['skirting-damaged=yes']],
    ['door to the hallway and one to the bedroom', ['way=Hallway', 'way=Bedroom']],
    ['the other side is the kitchen', ['behind=Kitchen']],
    ['ceiling height', ['measuring=ceiling']],
    ['we bought it 3 years ago', []],
  ])('%s', (text, want) => expect(read(text)).toEqual(want))
  it('gives a bare number to what was asked', () => {
    expect(read('2.7', 'ceiling')).toEqual(['ceiling=2.7'])
    expect(read('two metres seventy')).toEqual(expect.any(Array))
  })
  it('won’t change room on a poor fit', () => {
    expect(understand([{ value: "i'm in the bedroom", fit: -1 }])).toEqual([])
    expect(understand([{ value: "i'm in the bedroom", fit: 0 }])).toEqual([{ type: 'room', name: 'Bedroom' }])
  })
})

describe('the call', () => {
  it('opens with a few questions, then hands over', () => {
    const c = call()
    expect(c.start().say[0]).toMatch(/safe to go in/)
    expect(c.say('yep').say[0]).toMatch(/front of the house/)
    expect(c.snap()).toMatchObject({ photo: { room: 'job', item: 'front' } })
    c.say('the tenant is here')
    c.say('she says the shower has been leaking')
    expect(c.quiet().say[0]).toMatch(/worst room/)
    expect(c.g.inspection.job.answers.told).toBe('the tenant is here. she says the shower has been leaking')
  })
  it('says nothing while the inspector leads', () => {
    const c = inRoom()
    const n = c.every.length
    c.snap()
    c.say('moisture reading 100 percent')
    c.say('wet patch is 1.5 metres long and 400 high')
    c.say('left wall 3, wall ahead 2, ceiling is 2.4')
    c.say('plastered brick, blistering, skirting is timber and the skirting is swollen')
    expect(c.every.length).toBe(n)
    expect(c.room).toMatchObject({ condition: 'affected', photos: ['wide'], answers: { reading: 100, 'wet-length': 1.5, 'wet-height': 400, length: 3, width: 2, ceiling: 2.4, wall: 'brick', surface: ['blistering'], skirting: 'timber', 'skirting-damaged': 'yes' } })
  })
  it('prompts in a pause, twice at most, and longer after it has just asked', () => {
    const c = inRoom()
    const first = c.quiet()
    expect(first.say).toEqual(['What are you seeing in here?'])
    expect(first.after).toBeLessThanOrEqual(8000)
    expect(c.quiet().after).toBeGreaterThan(14000)
    for (let i = 0; i < 6; i++) c.quiet()
    expect(c.every.filter(l => l.startsWith('What are you seeing')).length).toBe(2)
  })
  it('asks for the sizes in one go, and takes them in one go', () => {
    const c = inRoom()
    c.say('it is wet in here, moisture reading 0, no skirting, tiled floor, floor is fine'); c.snap(); c.snap(true)
    c.say("it's damaged")
    let said = ''
    while (!/What size/.test(said)) said = c.quiet().say.join(' ')
    c.say('3.1, 2.2 by 1')
    c.say('left wall 3, wall ahead 2, ceiling is 2.4')
    expect(still(c.room!).map(i => i.id)).not.toEqual(expect.arrayContaining(['length']))
  })
  it('says once what is missing on the way out, then takes them at their word', () => {
    const c = inRoom()
    c.say("it's wet")
    const did = c.say('moving into the hallway')
    expect(did.say.slice(0, 2)).toEqual(['Before you go,', 'I still need'])
    expect(did.say).toHaveLength(5)
    expect(c.room?.name).toBe('Bathroom')
    // The next room's facts don't land in the last one
    c.say('moving into the hallway')
    expect(c.room?.name).toBe('Hallway')
    c.say('all dry in here')
    expect(c.room).toMatchObject({ name: 'Hallway', condition: 'dry' })
  })
  it('puts what comes after a room change in the new room', () => {
    const c = inRoom()
    c.say('this is the laundry, moisture reading 80 percent')
    expect(c.g.inspection.rooms.map(r => [r.name, r.answers.reading])).toEqual([['Bathroom', undefined], ['Laundry', 80]])
  })
  it('takes a gap filled on the way out, and carries on by itself', () => {
    const c = inRoom()
    c.say('all dry in here'); c.snap()
    expect(c.say('next room is the hallway').say.at(-1)).toBe('a meter reading.')
    c.say('0 percent')
    expect(c.room?.name).toBe('Hallway')
    expect(c.g.inspection.rooms[0].answers.reading).toBe(0)
  })
  it('goes back to a room instead of adding it twice', () => {
    const c = inRoom()
    c.say('this is the kitchen, all dry'); c.say('back in the bathroom'); c.say('back in the bathroom')
    expect(c.g.inspection.rooms).toHaveLength(2)
    expect(c.room?.name).toBe('Bathroom')
  })
  it('waits when asked to, warns straight away, and puts a mistake right', () => {
    const c = inRoom()
    c.say('hang on')
    expect(c.quiet(40000).say).toEqual([])
    expect(c.say('might be asbestos').say[0]).toMatch(/don’t touch it/)
    c.say('ceiling is 2.7')
    expect(c.say("that's wrong").say[0]).toMatch(/what should it be/)
    c.say('2.4')
    expect(c.room?.answers.ceiling).toBe(2.4)
  })
  it('writes down what it is told to, word for word', () => {
    const c = inRoom()
    c.say('make a note that the stain by the door looks old')
    expect(c.room?.answers.notes).toBe('the stain by the door looks old')
  })
  it('doesn’t interrupt over one size it missed among others', () => {
    const c = inRoom()
    expect(c.say('3.6, wall ahead 2.4').say).toEqual([])
  })
  it('joins a size said in two halves', () => {
    const c = inRoom()
    c.say('ceiling height'); c.say('2.7')
    expect(c.say('3.6').say[0]).toMatch(/measurement of/)
    c.say('left wall')
    expect(c.room?.answers).toMatchObject({ ceiling: 2.7, length: 3.6 })
  })
  it('finishes: gaps, anywhere else, then the private questions for later', () => {
    const c = inRoom()
    c.say('all dry in here'); c.snap(); c.say('moisture reading 0')
    expect(c.quiet().say[0]).toMatch(/Where to next/)
    expect(c.say("that's everything").say[0]).toMatch(/anywhere else/)
    expect(c.say('no').say[0]).toMatch(/plumber/)
    expect(c.snap().photo).toEqual({ room: 'job', item: 'plumbing' })
    expect(c.quiet().say[0]).toMatch(/back in the car/)
    expect(c.g.stage).toBe('over')
  })
  it('never says the cause or cover aloud, and only says recorded lines', () => {
    const lines = allLines()
    expect(lines.filter(l => /cause|cover|insur|should have/i.test(l))).toEqual([])
    const c = inRoom()
    c.say('shower is leaking, cabinets are damaged, floor is damaged')
    for (let i = 0; i < 60; i++) c.quiet()
    c.say("that's everything"); c.say('no'); c.say('yes'); c.say('no')
    expect(c.every.filter(l => !lines.includes(l))).toEqual([])
  })
})
