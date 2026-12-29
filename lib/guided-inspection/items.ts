// What the guided inspection asks, in order, and how each answer is given
// (docs/guided-inspections-plan.md §3 and §5, tech spec §32).
import { isWet, needsSpreadCheck } from './rules'

/** A way out of a room. `by` decides where flooring can stop (rules.ts). */
export type Way = { to: string; by: 'doorway' | 'open' | 'stairs' }
export type Value = string | number | string[] | Way[]

export type Option = { value: string; label: string; /** Said straight away when it's chosen. */ warn?: string }
export type Input =
  /** One of these, or typed. */
  | { type: 'choice'; options: Option[]; other?: boolean }
  /** Any of these, or none. */
  | { type: 'many'; options: Option[]; none: string; other?: boolean }
  /** Any of the rooms so far, the usual ones, or typed. */
  | { type: 'rooms'; none: string }
  | { type: 'number'; unit: 'm' | 'mm' | '%'; min: number; max: number }
  | { type: 'text'; quick?: string[] }
  | { type: 'ways' }

export type Room = {
  id: string
  name: string
  /** job: the whole house, asked once. outside: a fence, retaining wall or roof, with no room size or meter reading. */
  place: 'job' | 'room' | 'outside'
  /** dry: on the water's path, checked and found dry. Unknown until answered. */
  condition: 'affected' | 'dry' | null
  answers: Record<string, Value>
  /** Item ids with a photo. */
  photos: string[]
  /** Item id to the reason it couldn't be done. */
  skipped: Record<string, string>
}

type Base = {
  id: string
  ask: string
  short: string
  /** Shown under the question. */
  help?: string
  when?: (r: Room) => boolean
  /** On the screen only, never said aloud: the homeowner may be listening. */
  onScreenOnly?: boolean
  /** Job items: asked before the rooms, or before leaving. */
  at?: 'start' | 'end'
}
export type Item = Base & ({ kind: 'photo'; /** Usually takes more than one, so it waits for Done. */ several?: boolean } | { kind: 'answer'; input: Input })

export const options = (...labels: string[]): Option[] => labels.map(l => ({ value: l.toLowerCase(), label: l }))
export const YES_NO: Input = { type: 'choice', options: options('Yes', 'No') }
export const metres = (min: number, max: number): Input => ({ type: 'number', unit: 'm', min, max })
export const text = (...quick: string[]): Input => ({ type: 'text', quick })
export const choice = (...labels: string[]): Input => ({ type: 'choice', options: options(...labels), other: true })
export const many = (none: string, ...labels: string[]): Input => ({ type: 'many', options: options(...labels), none, other: true })

const num = (v: Value | undefined) => (typeof v === 'number' ? v : null)
const affected = (r: Room) => r.condition === 'affected'
/** What's damaged, once it's known (the live AI finds out first). Until then, everything might be. */
const known = (r: Room) => affected(r) && Array.isArray(r.answers.parts) && r.answers.parts.length > 0
const hit = (...parts: string[]) => (r: Room) => affected(r) && (!known(r) || (r.answers.parts as string[]).some(p => parts.includes(p)))
const water = (r: Room) => !known(r) || r.answers.water !== 'no'
const CEILING = ['ceiling', 'ceiling collapse']
const wetWall = (r: Room) => hit('walls', 'skirting', 'shower leak')(r) && water(r) && r.answers.wall !== 'none' && isWet(num(r.answers.reading))
/** Water runs down to these. A crack doesn't. */
const lowDown = (part: string) => (r: Room) => hit(part)(r) || (water(r) && hit('walls', 'skirting', 'floor', 'shower leak')(r))
const skirting = lowDown('skirting')
const floor = lowDown('floor')
const yes = (id: string) => (r: Room) => r.answers[id] === 'yes'

export const ROOM_ITEMS: Item[] = [
  { id: 'condition', kind: 'answer', ask: 'Is anything wet or damaged in here?', short: 'Anything wet or damaged?', input: { type: 'choice', options: [{ value: 'affected', label: 'Yes' }, { value: 'dry', label: 'No, it’s dry' }] } },
  { id: 'damage', kind: 'answer', ask: 'What’s the damage?', short: 'Damage', input: text(), when: known },
  {
    // The values are the extra checks they bring (extras.ts)
    id: 'parts', kind: 'answer', ask: 'Which parts are damaged?', short: 'What’s damaged', when: known,
    input: { type: 'many', none: 'Nothing', other: true, options: [
      { value: 'walls', label: 'Walls' }, { value: 'ceiling', label: 'Ceiling' }, { value: 'ceiling collapse', label: 'Ceiling, sagging or fallen', warn: 'Don’t stand under it.' },
      { value: 'skirting', label: 'Skirting' }, { value: 'floor', label: 'Floor' }, { value: 'cabinets', label: 'Cabinets' }, { value: 'door', label: 'Door' }, { value: 'shower leak', label: 'Shower or bath leaking' },
    ] },
  },
  { id: 'water', kind: 'answer', ask: 'Is it water damage?', short: 'Water damage?', input: YES_NO, when: known },
  { id: 'wide', kind: 'photo', ask: 'Photo of the whole room from the doorway.', short: 'Wide photo' },
  { id: 'wide-back', kind: 'photo', ask: 'Photo of the whole room from the opposite corner.', short: 'Photo back at the door', when: hit('walls', 'floor', ...CEILING) },
  { id: 'length', kind: 'answer', ask: 'How long is the wall on your left?', short: 'Left wall', input: metres(0.4, 25), when: hit('walls', 'floor', 'skirting', ...CEILING) },
  { id: 'width', kind: 'answer', ask: 'How long is the wall ahead?', short: 'Wall ahead', input: metres(0.4, 25), when: hit('walls', 'floor', 'skirting', ...CEILING) },
  { id: 'ceiling', kind: 'answer', ask: 'How high is the ceiling?', short: 'Ceiling height', input: metres(1.8, 8), when: hit('walls', ...CEILING) },
  { id: 'doors', kind: 'answer', ask: 'Where do the doorways and openings lead?', short: 'Doorways', help: 'Tap each room it joins, then how it joins.', input: { type: 'ways' }, when: floor },
  { id: 'wall', kind: 'answer', ask: 'What’s the damaged wall made of?', short: 'Wall material', input: { type: 'choice', options: [{ value: 'brick', label: 'Plastered brick' }, { value: 'plasterboard', label: 'Plasterboard' }, { value: 'tiles', label: 'Tiles' }, { value: 'none', label: 'No wall damage' }] }, when: hit('walls', 'shower leak') },
  { id: 'reading', kind: 'answer', ask: 'What does the moisture meter read, just above the skirting?', short: 'Meter reading', help: '100 is very wet, 30 almost dry, 0 dry.', input: { type: 'number', unit: '%', min: 0, max: 100 }, when: water },
  {
    id: 'spread', kind: 'answer', ask: 'Move the meter a hand’s width each way. Still high?', short: 'Still high either side?', input: YES_NO,
    when: r => affected(r) && water(r) && needsSpreadCheck({ reading: num(r.answers.reading), lengthM: num(r.answers['wet-length']), heightMm: num(r.answers['wet-height']) }),
  },
  { id: 'meter', kind: 'photo', ask: 'Photo of the meter on the wall, with the number showing.', short: 'Photo of the meter', when: wetWall },
  { id: 'wet-height', kind: 'answer', ask: 'How far up the wall is it wet?', short: 'Wet height', input: { type: 'number', unit: 'mm', min: 10, max: 5000 }, when: wetWall },
  { id: 'wet-length', kind: 'answer', ask: 'How long is the wet part?', short: 'Wet length', input: metres(0.05, 25), when: wetWall },
  { id: 'surface', kind: 'answer', ask: 'Any blistering, peeling or staining on the wall?', short: 'Wall surface', input: many('None', 'Blistering', 'Peeling', 'Staining', 'Mould'), when: wetWall },
  { id: 'other-side', kind: 'answer', ask: 'What’s on the other side of that wall?', short: 'What’s behind it', input: { type: 'rooms', none: 'Outside' }, when: wetWall },
  { id: 'skirting', kind: 'answer', ask: 'What’s the skirting?', short: 'Skirting', input: { type: 'choice', options: [{ value: 'mdf', label: 'MDF' }, ...options('Timber', 'Tiles'), { value: 'none', label: 'No skirting' }], other: true }, when: skirting },
  { id: 'skirting-damaged', kind: 'answer', ask: 'Is the skirting damaged?', short: 'Skirting damaged?', input: YES_NO, when: r => skirting(r) && r.answers.skirting !== undefined && r.answers.skirting !== 'none' },
  { id: 'skirting-size', kind: 'answer', ask: 'How high is the skirting, and what shape is its top edge?', short: 'Skirting size and shape', input: text(), when: r => skirting(r) && yes('skirting-damaged')(r) },
  { id: 'floor', kind: 'answer', ask: 'What’s the floor?', short: 'Floor', input: choice('Tiles', 'Carpet', 'Laminate', 'Hybrid', 'Vinyl', 'Engineered timber', 'Solid timber', 'Concrete'), when: floor },
  { id: 'floor-damaged', kind: 'answer', ask: 'Is the floor damaged?', short: 'Floor damaged?', input: YES_NO, when: floor },
  {
    // The values are the extra checks they bring (extras.ts)
    id: 'else', kind: 'answer', ask: 'What else is damaged in here?', short: 'Also damaged', when: r => affected(r) && !known(r),
    input: { type: 'many', none: 'Nothing else', other: true, options: [
      { value: 'ceiling collapse', label: 'Ceiling, sagging or fallen', warn: 'Don’t stand under it.' }, { value: 'ceiling stain', label: 'Ceiling, stained' },
      { value: 'shower leak', label: 'Shower or bath leaking' }, { value: 'cabinets', label: 'Cabinets' }, { value: 'door', label: 'Door' },
    ] },
  },
  { id: 'ceiling-type', kind: 'answer', ask: 'What’s the ceiling made of?', short: 'Ceiling type', input: choice('Plasterboard', 'Lath and plaster', 'Fibre cement'), when: r => known(r) && hit(...CEILING)(r) },
  { id: 'ceiling-size', kind: 'answer', ask: 'How big is the damaged part of the ceiling?', short: 'Damaged ceiling size', input: text(), when: r => known(r) && hit(...CEILING)(r) },
  { id: 'close', kind: 'photo', ask: 'Close photo of the damage, with your tape in it.', short: 'Close photo', several: true, when: affected },
]

export const OUTSIDE_ITEMS: Item[] = [
  { id: 'wide', kind: 'photo', ask: 'Photo of all of it, from further back.', short: 'Wide photo' },
  { id: 'close', kind: 'photo', ask: 'Close photo of the damage, with your tape in it.', short: 'Close photo', several: true },
  { id: 'damage', kind: 'answer', ask: 'What’s damaged?', short: 'Damage', input: text() },
]

const EVENT = { hose: 'A hose, tap or appliance', pipe: 'A burst pipe', shower: 'A shower or bath', overflow: 'An overflow or blocked drain', storm: 'Rain or a storm', unsure: 'Can’t tell yet' }
const event = (e: keyof typeof EVENT) => (r: Room) => r.answers.event === e

/** Asked once per job. */
export const JOB_ITEMS: Item[] = [
  {
    id: 'safety', kind: 'answer', at: 'start', ask: 'Before you go in: can you see any of these?', short: 'Safety check',
    input: { type: 'many', none: 'None, safe to start', other: true, options: [
      { value: 'power', label: 'Water near power', warn: 'Keep clear until the power is off at the board.' },
      { value: 'ceiling', label: 'Sagging ceiling', warn: 'Don’t stand under it.' },
      { value: 'asbestos', label: 'Might be asbestos', warn: 'Don’t touch, drill or break it.' },
      { value: 'sewage', label: 'Sewage', warn: 'Gloves and boots on. Don’t kneel in it.' },
      { value: 'dog', label: 'Dog on site', warn: 'Ask for it to be put away first.' },
    ] },
  },
  { id: 'front', kind: 'photo', at: 'start', ask: 'Photo of the front of the property, with the number showing.', short: 'Front of the property' },
  { id: 'met', kind: 'answer', at: 'start', ask: 'Who did you meet?', short: 'Person met', input: text('Nobody home') },
  { id: 'met-role', kind: 'answer', at: 'start', ask: 'Are they the owner or the tenant?', short: 'Owner or tenant', input: choice('Owner', 'Tenant', 'Agent'), when: r => r.answers.met !== undefined && r.answers.met !== 'Nobody home' },
  { id: 'told', kind: 'answer', at: 'start', ask: 'What do they believe happened, and who told them?', short: 'What they’ve been told', input: text() },
  { id: 'noticed', kind: 'answer', at: 'start', ask: 'When did they first notice it, and where?', short: 'First noticed', input: text() },
  { id: 'restorer', kind: 'answer', at: 'start', ask: 'Has a restorer been? What did they remove or dry?', short: 'Restorer', input: text('No') },
  { id: 'storeys', kind: 'answer', at: 'start', ask: 'How many storeys?', short: 'Storeys', input: { type: 'choice', options: [{ value: '1', label: '1' }, { value: '2', label: '2' }, { value: '3', label: '3 or more' }] } },
  { id: 'walls', kind: 'answer', at: 'start', ask: 'What are the outside walls?', short: 'Outside walls', input: choice('Double brick', 'Brick veneer', 'Framed and clad') },
  { id: 'roof', kind: 'answer', at: 'start', ask: 'What’s the roof?', short: 'Roof', input: choice('Tiles', 'Metal') },
  { id: 'base', kind: 'answer', at: 'start', ask: 'Is it on a slab or stumps?', short: 'Slab or stumps', input: choice('Slab', 'Stumps') },
  { id: 'age', kind: 'answer', at: 'start', ask: 'About how old is it?', short: 'Age', input: choice('Under 10 years', '10 to 30 years', '30 to 60 years', 'Over 60 years') },

  { id: 'event', kind: 'answer', at: 'end', onScreenOnly: true, ask: 'Where did the water come from?', short: 'Where the water came from', input: { type: 'choice', options: Object.entries(EVENT).map(([value, label]) => ({ value, label })), other: true } },
  { id: 'hose-part', kind: 'photo', at: 'end', ask: 'Photo of the part that failed, or the new one.', short: 'Failed part', when: event('hose') },
  { id: 'pipe-openings', kind: 'photo', at: 'end', ask: 'Photo of every opening the plumber made, with your tape in it.', short: 'Plumber’s openings', several: true, when: event('pipe') },
  { id: 'pipe-side', kind: 'answer', at: 'end', ask: 'Why was it opened from that side?', short: 'Why that side', input: text('Not opened yet'), when: event('pipe') },
  { id: 'pipe-finished', kind: 'answer', at: 'end', ask: 'Is the pipe repair finished?', short: 'Pipe repair finished?', input: YES_NO, when: event('pipe') },
  { id: 'overflow-why', kind: 'answer', at: 'end', ask: 'What overflowed or blocked, and who cleared it?', short: 'Overflow', input: text(), when: event('overflow') },
  { id: 'leak', kind: 'answer', at: 'end', ask: 'Can you see where it leaked?', short: 'Can the leak be seen?', input: { type: 'choice', options: [{ value: 'visible', label: 'Yes, I can see it' }, { value: 'concealed', label: 'No, it’s concealed' }, { value: 'none', label: 'Not a plumbing leak' }] } },
  { id: 'electrical', kind: 'answer', at: 'end', ask: 'Is anything electrical not working?', short: 'Electrical', input: { type: 'choice', options: [{ value: 'none', label: 'No' }, { value: 'obvious', label: 'Yes, clearly from this event' }, { value: 'unclear', label: 'Yes, not clear why' }] } },
  { id: 'roof-check', kind: 'answer', at: 'end', ask: 'Is the roof part of it?', short: 'Roof part of it?', input: { type: 'choice', options: [{ value: 'no', label: 'No' }, { value: 'found', label: 'Yes, leak found' }, { value: 'not found', label: 'Yes, can’t find the leak' }, { value: 'unsafe', label: 'Yes, can’t get up safely' }] } },
  { id: 'requested', kind: 'answer', at: 'end', ask: 'Did the insurer ask for any of these reports?', short: 'Insurer asked for', input: { type: 'many', none: 'None', options: options('Leak detection', 'Electrical', 'Roof') } },
  { id: 'prior-repairs', kind: 'answer', at: 'end', ask: 'Any earlier repairs in the damaged areas?', short: 'Earlier repairs', input: text('None seen') },
  { id: 'other-defects', kind: 'answer', at: 'end', onScreenOnly: true, ask: 'Any unrelated damage that could affect the repairs?', short: 'Unrelated damage', input: text('None seen') },
  { id: 'cause', kind: 'answer', at: 'end', onScreenOnly: true, ask: 'What do you think caused it, and what shows that?', short: 'Your view of the cause', help: 'Not sure is fine. Someone senior confirms it before the report goes out.', input: text('Not sure') },
  { id: 'over-time', kind: 'answer', at: 'end', onScreenOnly: true, ask: 'Did it happen at once, or build up over time?', short: 'At once or over time', input: { type: 'choice', options: [{ value: 'once', label: 'At once' }, { value: 'over time', label: 'Over time' }, { value: 'unsure', label: 'Not sure' }] } },
  { id: 'aware', kind: 'answer', at: 'end', onScreenOnly: true, ask: 'What could they have seen, and since when?', short: 'What was visible, and since when', input: text('Nothing visible', 'Not sure') },
]

export const COMMON_ROOMS = ['Kitchen', 'Bathroom', 'Ensuite', 'Toilet', 'Laundry', 'Bedroom', 'Hallway', 'Living area', 'Dining', 'Study', 'Robe', 'Garage']
/** The values are the extra checks they bring (extras.ts), where there are any. */
export const OUTSIDE_PLACES = ['Fence', 'Retaining wall', 'Roof', 'Outside wall', 'Patio']

/** What was typed, or null when it isn't a sensible answer. 3600 typed for metres is taken as millimetres. */
export function readNumber(typed: string, input: Extract<Input, { type: 'number' }>): number | null {
  const t = typed.trim().replace(',', '.')
  if (!/^(\d+\.?\d*|\.\d+)$/.test(t)) return null
  let n = Number(t)
  if (input.unit === 'm' && n >= 100) n /= 1000
  return n >= input.min && n <= input.max ? n : null
}

const label = (list: Option[], v: string) => list.find(o => o.value === v)?.label ?? v

/** An answer in words, for the screen and the written copy. */
export function showValue(item: Item, value: Value): string {
  const input = item.kind === 'answer' ? item.input : null
  if (typeof value === 'number') return input?.type === 'number' ? `${value}${input.unit === '%' ? '%' : ` ${input.unit}`}` : String(value)
  if (typeof value === 'string') return input?.type === 'choice' ? label(input.options, value) : value
  if (!value.length) return input?.type === 'many' || input?.type === 'rooms' ? input.none : 'None'
  return value.map(v => (typeof v === 'string' ? (input?.type === 'many' ? label(input.options, v) : v) : `${v.to} (${v.by === 'open' ? 'open' : v.by})`)).join(', ')
}

/** Safety wording for what was just chosen. */
export function warnings(item: Item, value: Value): string[] {
  if (item.kind !== 'answer' || (item.input.type !== 'many' && item.input.type !== 'choice')) return []
  const chosen: unknown[] = Array.isArray(value) ? value : [value]
  return item.input.options.flatMap(o => (o.warn && chosen.includes(o.value) ? [o.warn] : []))
}

/** A photo of anything, at any time. */
export const EXTRA_PHOTO: Item = { id: 'extra', kind: 'photo', ask: 'Photo of anything else worth showing.', short: 'Extra photo', several: true }
