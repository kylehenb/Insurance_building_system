// The guided inspection's checklist (docs/guided-inspections-plan.md, tech
// spec §32). It starts with no rooms: they're added as the inspector gets to
// them, up to the last minute. The same list serves an app that asks and an
// inspector who races ahead: whatever is said, tapped or photographed fills
// it in, in any order, and what's left is what the app asks or warns about.
import { EXTRA_ITEMS, type Extra } from './extras'
import { isWet, needsSpreadCheck } from './rules'

export type Value = string | number | boolean
export type Room = {
  id: string
  name: string
  /** outside: a fence, retaining wall or roof. No room size or meter reading. */
  place: 'room' | 'outside'
  /** What's damaged in it, which adds its own checks. */
  involves: Extra[]
  /** dry: on the water's path, checked and found dry. Unknown until answered. */
  condition: 'affected' | 'dry' | null
  answers: Record<string, Value>
  /** Item ids with a photo. */
  photos: string[]
  /** Item id to the reason it couldn't be done. */
  skipped: Record<string, string>
}
export type Inspection = { rooms: Room[]; /** Answers about the whole job. */ job: Record<string, Value>; /** Asked "anywhere else?" and told no, with this many rooms. */ nowhereElseAt: number | null }

export type Item = {
  id: string
  kind: 'answer' | 'photo'
  ask: string
  short: string
  when?: (r: Room) => boolean
  /** On the screen only, never said aloud: the homeowner may be listening. */
  onScreenOnly?: boolean
}

const affected = (r: Room) => r.condition === 'affected'
const reading = (r: Room) => (typeof r.answers.reading === 'number' ? r.answers.reading : null)
const wetWall = (r: Room) => affected(r) && r.answers.wall !== 'none' && isWet(reading(r))

export const ITEMS: Item[] = [
  { id: 'condition', kind: 'answer', ask: 'Is anything wet or damaged in here?', short: 'Anything wet?' },
  { id: 'wide', kind: 'photo', ask: 'Photo of the whole room from the doorway.', short: 'Wide photo' },
  { id: 'wide-back', kind: 'photo', ask: 'Photo of the whole room from the opposite corner.', short: 'Photo back at the door', when: affected },
  { id: 'length', kind: 'answer', ask: 'How long is the wall on your left?', short: 'Left wall', when: affected },
  { id: 'width', kind: 'answer', ask: 'How long is the wall ahead?', short: 'Wall ahead', when: affected },
  { id: 'ceiling', kind: 'answer', ask: 'How high is the ceiling?', short: 'Ceiling height', when: affected },
  { id: 'doors', kind: 'answer', ask: 'Where do the doorways and openings lead?', short: 'Doorways', when: affected },
  { id: 'wall', kind: 'answer', ask: 'What are the walls? Plastered brick, plasterboard, tiles, or no wall damage?', short: 'Wall material', when: affected },
  { id: 'reading', kind: 'answer', ask: 'What does the moisture meter read, just above the skirting?', short: 'Meter reading' },
  {
    id: 'spread', kind: 'answer', ask: 'Move the meter a hand’s width each way. Still high?', short: 'Still high either side?',
    when: r => affected(r) && needsSpreadCheck({ reading: reading(r), lengthM: num(r.answers['wet-length']), heightMm: num(r.answers['wet-height']) }),
  },
  { id: 'wet-height', kind: 'answer', ask: 'How far up the wall is it wet?', short: 'Wet height', when: wetWall },
  { id: 'wet-length', kind: 'answer', ask: 'How long is the wet part?', short: 'Wet length', when: wetWall },
  { id: 'surface', kind: 'answer', ask: 'Any blistering, peeling or staining on the wall?', short: 'Blistering, peeling, staining?', when: r => wetWall(r) && r.answers.wall === 'brick' },
  { id: 'other-side', kind: 'answer', ask: 'What’s on the other side of that wall?', short: 'What’s behind it?', when: wetWall },
  { id: 'skirting', kind: 'answer', ask: 'What’s the skirting, and is it damaged?', short: 'Skirting', when: affected },
  { id: 'floor', kind: 'answer', ask: 'What’s the floor, and is it damaged?', short: 'Floor', when: affected },
  { id: 'close', kind: 'photo', ask: 'Close photo of the damage, with your tape in it.', short: 'Close photo', when: affected },
]

const OUTSIDE = ['condition', 'wide', 'close']

/** Asked once per job. */
export const JOB_ITEMS: Item[] = [
  { id: 'told', kind: 'answer', ask: 'What does the homeowner believe happened, and who told them?', short: 'What they’ve been told' },
  { id: 'prior-repairs', kind: 'answer', ask: 'Any earlier repairs in the damaged areas?', short: 'Earlier repairs?' },
  { id: 'other-defects', kind: 'answer', ask: 'Any unrelated damage that could affect the repairs?', short: 'Unrelated damage?', onScreenOnly: true },
  { id: 'cause', kind: 'answer', ask: 'What do you think caused it, and what shows that? Not sure is fine.', short: 'Your view of the cause', onScreenOnly: true },
]

function num(v: Value | undefined): number | null {
  return typeof v === 'number' ? v : null
}

export const newInspection = (): Inspection => ({ rooms: [], job: {}, nowhereElseAt: null })

/** Adds a room at any time. A second "Bedroom" becomes "Bedroom 2". */
export function addRoom(i: Inspection, name: string, id: string, place: Room['place'] = 'room'): Inspection {
  const base = name.trim() || 'Room'
  const taken = new Set(i.rooms.map(r => r.name.toLowerCase()))
  let unique = base
  for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${base} ${n}`
  return { ...i, rooms: [...i.rooms, { id, name: unique, place, involves: [], condition: null, answers: {}, photos: [], skipped: {} }] }
}

const change = (i: Inspection, roomId: string, part: (r: Room) => Partial<Room>): Inspection =>
  ({ ...i, rooms: i.rooms.map(r => (r.id === roomId ? { ...r, ...part(r) } : r)) })

export function answer(i: Inspection, roomId: string, item: string, value: Value): Inspection {
  if (item === 'condition') return change(i, roomId, () => ({ condition: value === 'dry' ? 'dry' : 'affected' }))
  return change(i, roomId, r => ({ answers: { ...r.answers, [item]: value } }))
}
export const involve = (i: Inspection, roomId: string, extra: Extra) => change(i, roomId, r => ({ involves: r.involves.includes(extra) ? r.involves : [...r.involves, extra] }))
export const answerJob = (i: Inspection, item: string, value: Value): Inspection => ({ ...i, job: { ...i.job, [item]: value } })
export const photo = (i: Inspection, roomId: string, item: string) => change(i, roomId, r => ({ photos: r.photos.includes(item) ? r.photos : [...r.photos, item] }))
export const skip = (i: Inspection, roomId: string, item: string, reason: string) => change(i, roomId, r => ({ skipped: { ...r.skipped, [item]: reason } }))
export const nowhereElse = (i: Inspection): Inspection => ({ ...i, nowhereElseAt: i.rooms.length })

/** What a room still needs, in the order to ask it. */
export function missing(room: Room): Item[] {
  const items = room.place === 'outside' ? ITEMS.filter(i => OUTSIDE.includes(i.id)) : ITEMS
  return [...items, ...room.involves.flatMap(e => EXTRA_ITEMS[e])].filter(item => {
    if (item.id in room.skipped || (item.when && !item.when(room))) return false
    if (item.kind === 'photo') return !room.photos.includes(item.id)
    return item.id === 'condition' ? room.condition === null : !(item.id in room.answers)
  })
}

/** Before leaving the house: rooms with gaps, and whether "anywhere else?" still needs asking. */
export function beforeLeaving(i: Inspection): { gaps: { room: Room; items: Item[] }[]; job: Item[]; askAnywhereElse: boolean; ready: boolean } {
  const gaps = i.rooms.map(room => ({ room, items: missing(room) })).filter(g => g.items.length)
  // A room added since makes it worth asking again
  const askAnywhereElse = i.nowhereElseAt !== i.rooms.length
  const job = JOB_ITEMS.filter(item => !(item.id in i.job))
  return { gaps, job, askAnywhereElse, ready: i.rooms.length > 0 && !gaps.length && !job.length && !askAnywhereElse }
}
