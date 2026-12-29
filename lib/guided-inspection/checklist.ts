// The guided inspection's checklist (docs/guided-inspections-plan.md, tech
// spec §32). It starts with no rooms: they're added as the inspector gets to
// them, up to the last minute. The same list serves an app that asks and an
// inspector who races ahead: whatever is said, tapped or photographed fills
// it in, in any order, and what's left is what the app asks or warns about.
import { EXTRA_ITEMS, type Extra } from './extras'
import { JOB_ITEMS, OUTSIDE_ITEMS, ROOM_ITEMS, showValue, type Item, type Room, type Value, type Way } from './items'
import { reportsNeeded, type SpecialistReport } from './rules'

export type { Item, Room, Value } from './items'

export type Inspection = {
  /** Answers and photos about the whole job. */
  job: Room
  rooms: Room[]
  /** Asked "anywhere else?" and told no, with this many rooms. */
  nowhereElseAt: number | null
  /** Item id to why the inspector doesn't want it in any room. REST: nothing more at all. */
  notNeeded?: Record<string, string>
}

/** Everything not yet answered, in a skipped list. */
export const REST = '*'

const blank = (id: string, name: string, place: Room['place']): Room => ({ id, name, place, condition: null, answers: {}, photos: [], skipped: {} })

export const newInspection = (): Inspection => ({ job: blank('job', 'The property', 'job'), rooms: [], nowhereElseAt: null })

/** Adds a room at any time. A second "Bedroom" becomes "Bedroom 2". */
export function addRoom(i: Inspection, name: string, id: string, place: 'room' | 'outside' = 'room'): Inspection {
  const base = name.trim() || 'Room'
  const taken = new Set(i.rooms.map(r => r.name.toLowerCase()))
  let unique = base
  for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${base} ${n}`
  const room = { ...blank(id, unique, place), skipped: { ...i.notNeeded } }
  // Which checks a fence or retaining wall brings, whatever it's renamed to
  if (place === 'outside') room.answers.is = base.toLowerCase()
  return { ...i, rooms: [...i.rooms, room] }
}

/** A room added by mistake. */
export const removeRoom = (i: Inspection, roomId: string): Inspection => {
  const rooms = i.rooms.filter(r => r.id !== roomId)
  return { ...i, rooms, nowhereElseAt: i.nowhereElseAt === i.rooms.length ? rooms.length : i.nowhereElseAt }
}

const change = (i: Inspection, roomId: string, part: (r: Room) => Partial<Room>): Inspection => {
  const apply = (r: Room) => (r.id === roomId ? { ...r, ...part(r) } : r)
  return { ...i, job: apply(i.job), rooms: i.rooms.map(apply) }
}
const without = <T,>(o: Record<string, T>, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key))

export const roomById = (i: Inspection, id: string): Room | undefined => (id === i.job.id ? i.job : i.rooms.find(r => r.id === id))

/** An answer, first or changed. Something skipped earlier no longer is. */
export function answer(i: Inspection, roomId: string, item: string, value: Value): Inspection {
  return change(i, roomId, r => ({
    skipped: without(r.skipped, item),
    ...(item === 'condition' ? { condition: value === 'dry' ? 'dry' : 'affected' } : { answers: { ...r.answers, [item]: value } }),
  }))
}
export const photo = (i: Inspection, roomId: string, item: string) => change(i, roomId, r => ({ photos: r.photos.includes(item) ? r.photos : [...r.photos, item], skipped: without(r.skipped, item) }))
/** A wrong answer, taken back: it's needed again. */
export const unanswer = (i: Inspection, roomId: string, item: string) => change(i, roomId, r => (item === 'condition' ? { condition: null } : { answers: without(r.answers, item) }))
/** Something said to be noted down, in the room it was said in. */
export const addNote = (i: Inspection, roomId: string, text: string) => change(i, roomId, r => ({ answers: { ...r.answers, notes: [r.answers.notes, text].filter(Boolean).join('\n') } }))
/** Its last photo was deleted, so it's needed again. */
export const noPhoto = (i: Inspection, roomId: string, item: string) => change(i, roomId, r => ({ photos: r.photos.filter(p => p !== item) }))
export const skip = (i: Inspection, roomId: string, item: string, reason: string) => change(i, roomId, r => ({ skipped: { ...r.skipped, [item]: reason } }))
/** The inspector says it's not needed, in one room or on the whole job. Their word is final, and the notes say so. */
export function leaveOut(i: Inspection, roomId: string | null, items: string[], reason: string): Inspection {
  const why = Object.fromEntries(items.map(id => [id, reason]))
  if (roomId) return items.reduce((all, id) => skip(all, roomId, id, reason), i)
  const all = (r: Room): Room => ({ ...r, skipped: { ...r.skipped, ...why } })
  return { ...i, job: all(i.job), rooms: i.rooms.map(all), notNeeded: { ...i.notNeeded, ...why } }
}
export const nowhereElse = (i: Inspection): Inspection => ({ ...i, nowhereElseAt: i.rooms.length })

function extras(room: Room): Extra[] {
  const asList = (v: Value | undefined) => (Array.isArray(v) ? v : [])
  const chosen = [room.answers.is, ...asList(room.answers.else), ...asList(room.answers.parts)]
  const list = (Object.keys(EXTRA_ITEMS) as Extra[]).filter(e => chosen.includes(e))
  return room.condition === 'affected' && room.answers['floor-damaged'] === 'yes' ? [...list, 'floor replacement'] : list
}

/** Everything that applies to this room, answered or not. */
export function itemsFor(room: Room): Item[] {
  const items = room.place === 'job' ? JOB_ITEMS : room.place === 'outside' ? OUTSIDE_ITEMS : ROOM_ITEMS
  // A room since marked dry keeps its answers, but isn't asked about them
  const more = room.place === 'room' && room.condition !== 'affected' ? [] : extras(room)
  return [...items, ...more.flatMap(e => EXTRA_ITEMS[e])].filter(item => !item.when || item.when(room))
}

export const valueOf = (room: Room, item: Item): Value | undefined => (item.id === 'condition' ? room.condition ?? undefined : room.answers[item.id])
export const isDone = (room: Room, item: Item) => (item.kind === 'photo' ? room.photos.includes(item.id) : valueOf(room, item) !== undefined)

/** What a room still needs, in the order to ask it. */
export const missing = (room: Room): Item[] => (REST in room.skipped ? [] : itemsFor(room)).filter(item => !(item.id in room.skipped) && !isDone(room, item))

/** Before leaving the house: rooms with gaps, and whether "anywhere else?" still needs asking. */
export function beforeLeaving(i: Inspection): { gaps: { room: Room; items: Item[] }[]; job: Item[]; askAnywhereElse: boolean; ready: boolean } {
  const gaps = i.rooms.map(room => ({ room, items: missing(room) })).filter(g => g.items.length)
  // A room added since makes it worth asking again
  const askAnywhereElse = i.nowhereElseAt !== i.rooms.length
  const job = missing(i.job)
  return { gaps, job, askAnywhereElse, ready: i.rooms.length > 0 && !gaps.length && !job.length && !askAnywhereElse }
}

/** Rooms a doorway leads to that haven't been added yet. */
export function nextRooms(i: Inspection): string[] {
  const have = new Set(i.rooms.map(r => r.name.toLowerCase()))
  const ways = i.rooms.flatMap(r => ((r.answers.doors ?? []) as Way[]).map(w => w.to))
  return [...new Set(ways)].filter(name => !have.has(name.toLowerCase()) && name !== 'Outside')
}

/** The specialist reports to arrange, from the answers so far. */
export function reportsFor(i: Inspection) {
  const a = i.job.answers
  return reportsNeeded({
    leak: a.leak === 'concealed' || a.leak === 'visible' ? a.leak : null,
    electrical: a.electrical === 'obvious' || a.electrical === 'unclear' ? { obvious: a.electrical === 'obvious' } : null,
    roof: a['roof-check'] === undefined || a['roof-check'] === 'no' ? null : { storeys: Number(a.storeys) || 1, leakFound: a['roof-check'] === 'found', safeToAccess: a['roof-check'] !== 'unsafe' },
    requested: Array.isArray(a.requested) ? (a.requested as SpecialistReport[]) : [],
  })
}

/** The whole inspection in words, to read or send. */
export function written(i: Inspection, title: string, photoCount: (roomId: string) => number): string {
  const section = (r: Room) => {
    const lines = itemsFor(r).flatMap(item => {
      if (item.id in r.skipped) return [`${item.short}: left out (${r.skipped[item.id]})`]
      const v = valueOf(r, item)
      return item.kind === 'answer' && v !== undefined ? [`${item.short.replace(/\?$/, '')}: ${showValue(item, v)}`] : []
    })
    const left = missing(r)
    const n = photoCount(r.id)
    return [r.name.toUpperCase(), ...lines, ...(r.answers.notes ? [`Notes: ${r.answers.notes}`] : []), `Photos: ${n}`, ...(REST in r.skipped ? [`Inspector left out the rest: ${r.skipped[REST]}`] : []), ...(left.length ? [`Not done: ${left.map(x => x.short).join(', ')}`] : [])].join('\n')
  }
  const reports = reportsFor(i)
  return [title, section(i.job), ...i.rooms.map(section), ...(reports.length ? [`REPORTS TO ARRANGE\n${reports.map(r => `${r.report}: ${r.why}`).join('\n')}`] : [])].join('\n\n')
}
