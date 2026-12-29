// The senior person on the other end of the call, for when there's no signal
// (docs/guided-inspections-plan.md §6, tech spec §32). The inspector leads:
// this listens, fills in the checklist, and speaks only to open the call, when
// it goes quiet, when they move on with something missing, or for safety. A
// live AI can take its place on the same screen.
import { addNote, addRoom, answer, itemsFor, missing, nowhereElse, photo, roomById, skip, type Inspection, type Item, type Room, type Value } from './checklist'
import { EXTRA_ITEMS } from './extras'
import type { Way } from './items'
import { isWet } from './rules'
import { numberFor, type Heard } from './talk'

export type Stage = 'safe' | 'front' | 'story' | 'tour' | 'elsewhere' | 'plumbing' | 'over'
export type Guide = {
  inspection: Inspection
  stage: Stage
  room: string | null
  /** The item just asked about: a bare "yes" or "three point six" belongs to it. */
  asked: string | null
  /** How many times each thing has been asked, by room. Twice at most. */
  times: Record<string, number>
  /** On the way out of a room that isn't finished: where to, once it is. */
  going: { room: string } | 'finish' | null
  /** Said on its own just now, waiting for its other half. */
  measuring: string | null
  loose: string | null
  halfAt: number
  photoFor: string | null
  last: { room: string; before: Room; item: string } | null
  said: string[]
  /** When something last happened, and until when to leave them alone. */
  at: number
  quietUntil: number
}

export type Happened =
  | { type: 'start' }
  | { type: 'heard'; heard: Heard[]; raw: string }
  /** closeUp: taken on the 1x lens. */
  | { type: 'photo'; closeUp: boolean }
  | { type: 'tick' }
export type Did = {
  guide: Guide
  /** To speak, joined in order. Every line is in allLines(). */
  say: string[]
  /** Just filled in, to show for a moment. */
  noted: { room: string; item: string }[]
  /** They asked for a photo to be taken. */
  snap: boolean
  /** Where a photo just taken belongs. */
  photo: { room: string; item: string } | null
}

export const newGuide = (inspection: Inspection, now: number, from?: { stage: Stage; room: string | null }): Guide => ({
  inspection, stage: from?.stage ?? 'safe', room: from?.room ?? null, asked: null, times: {}, going: null, measuring: null, loose: null, halfAt: 0, photoFor: null, last: null, said: [], at: now, quietUntil: 0,
})

/** What's worth asking for, in order, and how. The rest is taken if it's
 * offered, but never asked for: an inspection isn't a hundred questions. */
const ASK: Record<string, string> = {
  condition: 'What are you seeing in here?',
  wide: 'Get me a wide shot from the doorway.',
  reading: 'What’s the moisture meter saying, down low?',
  spread: 'Try the meter a hand’s width either side. Is it still high?',
  'wet-height': 'How far up the wall is it wet?',
  'wet-length': 'And how long is the wet part?',
  meter: 'Get a photo of the meter on the wall, with the number showing.',
  close: 'Get in close on the damage, with your tape in the photo.',
  length: 'How long is the left wall?',
  width: 'And the wall ahead?',
  ceiling: 'How high is the ceiling?',
  wall: 'Is that wall plastered brick, or plasterboard?',
  floor: 'What’s the floor in here?',
  'floor-damaged': 'Is the floor damaged?',
  skirting: 'What’s the skirting made of?',
  'skirting-damaged': 'Is the skirting damaged?',
  else: 'Anything else damaged in here? Cabinets, ceiling, doors?',
  'other-side': 'What’s on the other side of that wall?',
  doors: 'Which rooms does this one lead to?',
  'wide-back': 'Now a wide shot from the opposite corner.',
  damage: 'Tell me what’s damaged.',
}
/** Asked together when none of them is known. */
const TOGETHER: { items: string[]; say: string }[] = [
  { items: ['wet-height', 'wet-length'], say: 'How high is it wet, and how long is the wet part?' },
  { items: ['length', 'width', 'ceiling'], say: 'What size is the room? Left wall, wall ahead, and the ceiling height.' },
  { items: ['floor', 'skirting'], say: 'What are the floor and the skirting?' },
]
/** For "before you go, I still need…". */
const NEED: Record<string, string> = {
  condition: 'to know if it’s wet or dry', wide: 'a wide photo', reading: 'a meter reading', spread: 'a reading either side', 'wet-height': 'how high it’s wet', 'wet-length': 'how long the wet part is',
  meter: 'a photo of the meter', close: 'a close photo of the damage', length: 'the left wall', width: 'the wall ahead', ceiling: 'the ceiling height', wall: 'what the wall’s made of', floor: 'the floor type',
  'floor-damaged': 'whether the floor’s damaged', skirting: 'the skirting type', 'skirting-damaged': 'whether the skirting’s damaged', else: 'anything else that’s damaged', 'other-side': 'what’s behind that wall',
  doors: 'where the doorways lead', 'wide-back': 'a photo from the opposite corner', damage: 'what’s damaged',
}
const DETAILS = 'a few details on the damage'

const LINES = {
  hello: 'Hi, I’m here with you. First up, is it safe to go in?',
  again: 'I’m back with you. Carry on where you left off.',
  safe: 'Good. Show me the front of the house, with the number in the photo.',
  notSafe: 'Okay, don’t go in. Make it safe first, and tell me when it is.',
  story: 'Who’s there with you, and what do they say happened?',
  tour: 'Thanks. Take me to the worst room, and tell me where you are.',
  where: 'Which room are you in?',
  before: 'Before you go,',
  need: 'I still need',
  thanks: 'Thanks. Carry on.',
  roomDone: 'That’s all I need in here. Where to next?',
  elsewhere: 'Did the water get anywhere else?',
  there: 'Okay, take me there, and tell me where you are.',
  unfinished: 'One of the other rooms isn’t finished. It’s on your screen.',
  plumbing: 'Last one. If a plumber’s been, show me the part that failed, or the holes they made, with your tape in the photo.',
  over: 'Great work, that’s everything I need on site. I’ve left a few questions on the screen for when you’re back in the car.',
  wait: 'No worries, take your time.',
  which: 'What was that a measurement of?',
  wrong: 'Okay, what should it be?',
  repeat: 'Sorry, say that again?',
  asbestos: 'Careful, don’t touch it, drill it or break it.',
  power: 'Stay clear of it until the power’s off at the board.',
  ceiling: 'Don’t stand under that ceiling.',
  sewage: 'Gloves and boots on, and don’t kneel in it.',
}

const extraItems = Object.values(EXTRA_ITEMS).flat()
const askLine = (item: Item) => ASK[item.id] ?? item.ask
/** Every line it can say, to be recorded (scripts/guided/make-voice.py). */
export const allLines = (): string[] => [...new Set([
  ...Object.values(LINES), ...Object.values(ASK), ...TOGETHER.map(t => t.say), ...extraItems.map(askLine),
  ...[...Object.values(NEED), DETAILS].flatMap(n => [`${n},`, `and ${n}.`, `${n}.`]),
])]

/** What a room still needs that's worth asking for. */
export function still(room: Room): Item[] {
  const order = Object.keys(ASK)
  const place = (i: Item) => { const at = order.indexOf(i.id); return at < 0 ? order.length : at }
  const left = missing(room)
  // Nothing else is worth asking until it's known whether it's wet
  if (room.place === 'room' && room.condition === null) return left.filter(i => i.id === 'condition' || i.id === 'wide')
  return left.filter(i => i.id in ASK || extraItems.some(e => e.id === i.id)).sort((a, b) => place(a) - place(b))
}

const joined = (items: Item[]): string[] => {
  const names = [...new Set(items.map(i => NEED[i.id] ?? DETAILS))].slice(0, 3)
  return names.length === 1 ? [`${names[0]}.`] : names.map((n, i) => (i === names.length - 1 ? `and ${n}.` : `${n},`))
}

const FIRST_QUIET_MS = 7000
/** Job photos asked for as one: which it is gets sorted out afterwards. */
const PLUMBING = ['hose-part', 'pipe-openings']
const NEXT_QUIET_MS = 16000
const STORY_QUIET_MS = 4500
const WAIT_MS = 45000
const HALF_SAID_MS = 9000

export function happened(before: Guide, event: Happened, now: number, newId: () => string): Did {
  const g: Guide = { ...before }
  const did: Did = { guide: g, say: [], noted: [], snap: false, photo: null }
  const here = () => (g.room ? roomById(g.inspection, g.room) : undefined)
  const speak = (...lines: string[]) => { did.say = lines; g.said = lines; g.at = now }
  const askFor = (item: Item, line: string) => { g.asked = item.id; g.photoFor = item.kind === 'photo' ? item.id : null; speak(line) }

  const put = (roomId: string, item: string, value: Value) => {
    const room = roomById(g.inspection, roomId)
    if (!room) return
    g.last = { room: roomId, before: room, item }
    g.inspection = answer(g.inspection, roomId, item, value)
    // Damage in a room nobody has called wet yet means it is
    const damaged = (item === 'reading' && typeof value === 'number' && isWet(value)) || /^(wet-|surface|else)/.test(item) || (item.endsWith('-damaged') && value === 'yes')
    if (room.place === 'room' && damaged && room.condition !== 'affected' && (!Array.isArray(value) || value.length)) g.inspection = answer(g.inspection, roomId, 'condition', 'affected')
    if (item === g.asked) g.asked = null
    did.noted.push({ room: roomId, item })
  }
  const add = (roomId: string, item: string, value: string) => {
    const now = roomById(g.inspection, roomId)?.answers[item]
    put(roomId, item, [...new Set([...(Array.isArray(now) ? (now as string[]) : []), value])])
  }

  const enter = (roomId: string) => { g.room = roomId; g.stage = 'tour'; g.going = null; g.asked = null; g.photoFor = null }
  const find = (name: string) => g.inspection.rooms.find(r => r.name.toLowerCase() === name.toLowerCase())
  const finish = () => {
    const other = g.inspection.rooms.find(r => still(r).length && !(`${r.id}:leaving` in g.times))
    if (other) {
      g.times = { ...g.times, [`${other.id}:leaving`]: 1 }
      g.room = other.id
      g.going = 'finish'
      return speak(LINES.unfinished, LINES.need, ...joined(still(other)))
    }
    if (g.inspection.nowhereElseAt !== g.inspection.rooms.length) { g.stage = 'elsewhere'; g.going = null; g.asked = null; return speak(LINES.elsewhere) }
    g.going = null
    if (g.stage !== 'plumbing' && !PLUMBING.some(p => g.inspection.job.photos.includes(p))) { g.stage = 'plumbing'; return speak(LINES.plumbing) }
    end()
  }
  const end = () => { g.stage = 'over'; g.asked = null; speak(LINES.over) }
  const go = (to: NonNullable<Guide['going']>) => {
    if (to === 'finish') return finish()
    const known = find(to.room)
    if (known) return enter(known.id)
    const id = newId()
    g.inspection = addRoom(g.inspection, to.room, id, OUTSIDE.has(to.room) ? 'outside' : 'room')
    enter(id)
  }
  /** Leaving: say once what's missing, then let them go. */
  const leave = (to: NonNullable<Guide['going']>) => {
    const room = here()
    const left = room ? still(room) : []
    if (!room || !left.length || `${room.id}:leaving` in g.times) return go(to)
    g.times = { ...g.times, [`${room.id}:leaving`]: 1 }
    g.going = to
    g.asked = left.length === 1 ? left[0].id : null
    g.photoFor = left.find(i => i.kind === 'photo')?.id ?? null
    speak(LINES.before, LINES.need, ...joined(left))
  }
  /** Something for the room they're in, unless they've plainly started on the next one. */
  const target = (item: string): string | null => {
    const room = here()
    if (g.going && g.going !== 'finish' && room && !still(room).some(i => i.id === item)) go(g.going)
    return g.room
  }

  if (event.type === 'start') {
    // Picked up again: from the last thing it asked, or from wherever they are
    if (g.stage === 'front') speak(LINES.safe)
    else if (g.stage === 'story') speak(LINES.story)
    else if (g.stage !== 'safe') { if (g.stage !== 'tour') g.stage = 'tour'; g.asked = null; speak(LINES.again) }
    else { g.asked = 'safe'; speak(LINES.hello) }
    return did
  }

  if (event.type === 'photo') {
    g.at = now
    const room = here()
    if (g.stage === 'safe' || g.stage === 'front') {
      did.photo = { room: g.inspection.job.id, item: 'front' }
      g.inspection = photo(g.inspection, g.inspection.job.id, 'front')
      g.stage = 'story'
      g.asked = 'told'
      speak(LINES.story)
      return did
    }
    if (g.stage === 'plumbing') {
      did.photo = { room: g.inspection.job.id, item: 'plumbing' }
      for (const p of PLUMBING) g.inspection = photo(g.inspection, g.inspection.job.id, p)
      did.noted.push(did.photo)
      return did
    }
    if (!room) { did.photo = { room: g.inspection.job.id, item: 'extra' }; return did }
    const items = itemsFor(room)
    const need = (id: string) => items.some(i => i.id === id) && !room.photos.includes(id)
    const item = g.photoFor && items.some(i => i.id === g.photoFor) ? g.photoFor : need('wide') ? 'wide' : event.closeUp && need('close') ? 'close' : 'extra'
    did.photo = { room: room.id, item }
    if (item !== 'extra') g.inspection = photo(g.inspection, room.id, item)
    if (g.asked === item) g.asked = null
    g.photoFor = null
    did.noted.push(did.photo)
  }

  if (event.type === 'heard') {
    g.at = now
    let useful = false
    if (event.heard.some(h => h.type === 'command' && h.name === 'note')) {
      const text = event.raw.replace(/^.*?(make a note|take a note|for the notes|note that|write that down|write down)( that)?\s*/i, '') || event.raw
      const id = g.room ?? g.inspection.job.id
      g.inspection = addNote(g.inspection, id, text)
      did.noted.push({ room: id, item: 'notes' })
      return did
    }
    if (now > g.halfAt + HALF_SAID_MS) g.loose = g.measuring = null
    for (const [n, h] of event.heard.entries()) {
      if (h.type !== 'number') useful = true
      if (h.type === 'warn') {
        if (h.what === 'asbestos') speak(LINES.asbestos)
        else speak(LINES[h.what])
      } else if (h.type === 'room') {
        if (find(h.name)?.id === g.room && g.room) g.going = null
        // Already describing the next room: too late to call them back, so it comes up at the end
        else if (event.heard.slice(n + 1).some(x => x.type !== 'command')) go({ room: h.name })
        else leave({ room: h.name })
      } else if (h.type === 'photo') { g.photoFor = h.item; did.snap = true }
      else if (h.type === 'answer') { const r = target(h.item); if (r) put(r, h.item, h.value) }
      else if (h.type === 'also') {
        const r = target('else')
        if (r) add(r, 'else', h.value)
        if (h.value === 'ceiling collapse') speak(LINES.ceiling)
      } else if (h.type === 'surface') { const r = target('surface'); if (r) add(r, 'surface', h.value) }
      else if (h.type === 'behind') { const r = target('other-side'); if (r) put(r, 'other-side', [h.to]) }
      else if (h.type === 'way') {
        const r = target('doors')
        const have = ((r && roomById(g.inspection, r)?.answers.doors) || []) as Way[]
        if (r) put(r, 'doors', [...have.filter(w => w.to !== h.to), { to: h.to, by: h.open ? 'open' : 'doorway' }])
      } else if (h.type === 'measuring') {
        const n = g.loose ? numberFor(h.item, g.loose) : null
        const r = n === null ? null : target(h.item)
        if (r && n !== null) { put(r, h.item, n); g.loose = null } else { g.measuring = h.item; g.halfAt = now }
      } else if (h.type === 'number') {
        const n = g.measuring ? numberFor(g.measuring, h.say) : null
        const r = n === null ? null : target(g.measuring!)
        if (r && n !== null) { put(r, g.measuring!, n); useful = true } else if (g.stage === 'tour' && g.room && !did.say.length) {
          // Worth asking about only if it's all they said: otherwise it comes up in the next pause
          useful = true
          if (event.heard.every(x => x.type === 'number')) { g.loose = h.say; g.halfAt = now; speak(LINES.which) }
        }
        g.measuring = null
      } else command(h.name)
    }
    if (!useful || g.stage === 'story') free(event.raw)
    const room = here()
    // They filled the gap on the way out
    if (g.going && room && !still(room).length && !did.say.length) { const to = g.going; g.going = null; if (to !== 'finish') speak(LINES.thanks); go(to) }
  }

  function command(name: Extract<Heard, { type: 'command' }>['name']) {
    const room = here()
    const item = g.asked && room ? itemsFor(room).find(i => i.id === g.asked) : undefined
    if (name === 'photo') { did.snap = true; return }
    if (name === 'note') return
    if (name === 'wait') { g.quietUntil = now + WAIT_MS; return speak(LINES.wait) }
    if (name === 'repeat') { if (g.said.length) speak(...g.said); return }
    if (g.stage === 'safe') {
      if (name === 'safe' || name === 'yes') { g.stage = 'front'; g.asked = null; g.inspection = answer(g.inspection, 'job', 'safety', []); did.noted.push({ room: 'job', item: 'safety' }); speak(LINES.safe) }
      else if (name === 'no') speak(LINES.notSafe)
      return
    }
    if (g.stage === 'elsewhere') {
      if (name === 'yes') { g.stage = 'tour'; g.room = null; speak(LINES.there) }
      else if (name === 'no' || name === 'done') { g.inspection = nowhereElse(g.inspection); finish() }
      return
    }
    if (g.stage === 'plumbing') {
      if (name === 'no' || name === 'done' || name === 'skip') end()
      return
    }
    if (name === 'missed') {
      const left = room ? still(room) : []
      return room ? left.length ? speak(LINES.need, ...joined(left)) : speak(LINES.roomDone) : speak(LINES.where)
    }
    if (name === 'skip') {
      if (g.going) { const to = g.going; g.going = null; return go(to) }
      if (item && room) { g.inspection = skip(g.inspection, room.id, item.id, 'Said to skip it'); g.asked = null; g.photoFor = null }
      return
    }
    // About what was just noted
    if (name === 'wrong') {
      if (!g.last) return
      const { room: id, before: old, item: wrong } = g.last
      const back = (r: Room) => (r.id === id ? old : r)
      g.inspection = { ...g.inspection, job: back(g.inspection.job), rooms: g.inspection.rooms.map(back) }
      g.last = null
      g.asked = wrong
      return speak(LINES.wrong)
    }
    if (name === 'done') return g.stage === 'tour' ? leave('finish') : undefined
    if (name === 'yes' || name === 'no') {
      if (item?.kind === 'answer' && room) {
        if (item.input.type === 'choice' && item.input.options.some(o => o.value === name)) return put(room.id, item.id, name)
        if (name === 'no' && item.id === 'condition') return put(room.id, 'condition', 'dry')
        if (name === 'no' && (item.input.type === 'many' || item.input.type === 'text')) return put(room.id, item.id, item.input.type === 'many' ? [] : 'No')
      }
      if (name === 'no' && g.going) { const to = g.going; g.going = null; return go(to) }
    }
  }

  /** Talk with nothing recognised in it: kept as written when it answers a question in their own words. */
  function free(raw: string) {
    const words = raw.trim()
    if (words.split(' ').length < 2) return
    if (g.stage === 'story') {
      const so = g.inspection.job.answers.told
      g.inspection = answer(g.inspection, 'job', 'told', [so, words].filter(Boolean).join('. '))
      return
    }
    const room = here()
    const item = room && itemsFor(room).find(i => i.id === g.asked)
    if (room && item?.kind === 'answer') {
      if (item.input.type === 'text' || (item.input.type === 'choice' && item.input.other && extraItems.some(e => e.id === item.id))) put(room.id, item.id, words)
      else if (item.id !== 'condition' && !did.say.length) speak(LINES.repeat)
    }
  }

  if (event.type === 'tick') {
    const quiet = now - g.at
    if (now < g.quietUntil || g.stage === 'over') return did
    if (g.stage === 'story') {
      const told = g.inspection.job.answers.told !== undefined
      if (quiet > (told ? STORY_QUIET_MS : NEXT_QUIET_MS)) { g.stage = 'tour'; g.asked = null; speak(LINES.tour) }
      return did
    }
    const room = here()
    if (g.going && quiet > NEXT_QUIET_MS) { const to = g.going; g.going = null; go(to); return did }
    if (g.stage === 'plumbing' && quiet > NEXT_QUIET_MS) { end(); return did }
    if (g.going || g.stage !== 'tour') return did
    const count = (key: string) => g.times[key] ?? 0
    const once = (key: string) => { g.times = { ...g.times, [key]: count(key) + 1 } }
    if (!room) {
      if (quiet > NEXT_QUIET_MS && count('where') < 3) { once('where'); speak(LINES.where) }
      return did
    }
    // Longer after it has just asked something: measuring takes a while
    if (quiet < (g.asked ? NEXT_QUIET_MS : FIRST_QUIET_MS)) return did
    const left = still(room)
    const next = left.find(i => count(`${room.id}:${i.id}`) < 2)
    if (!left.length) {
      if (!count(`${room.id}:done`)) { once(`${room.id}:done`); g.asked = null; speak(LINES.roomDone) }
    } else if (next) {
      const set = TOGETHER.find(t => t.items[0] === next.id && t.items.every(id => left.some(i => i.id === id)) && !count(`${room.id}:${next.id}`))
      once(`${room.id}:${next.id}`)
      askFor(next, set ? set.say : askLine(next))
    }
  }
  return did
}

const OUTSIDE = new Set(['Fence', 'Retaining wall', 'Roof', 'Patio', 'Outside wall'])
