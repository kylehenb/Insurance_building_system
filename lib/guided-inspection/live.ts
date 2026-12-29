// The live AI on the inspection call (tech spec §32): what it's told, and what
// it can do. The checklist, the owner's rules and every saved fact stay here,
// so the AI can be changed without losing any of them.
import { addNote, addRoom, answer, itemsFor, missing, nowhereElse, photo, roomById, skip, type Inspection, type Item, type Room, type Value } from './checklist'
import { EXTRA_ITEMS } from './extras'
import { COMMON_ROOMS, JOB_ITEMS, OUTSIDE_ITEMS, OUTSIDE_PLACES, ROOM_ITEMS, showValue, type Way } from './items'
import type { GuidedJob } from './job'

const how = (i: Item): string => {
  if (i.kind === 'photo') return 'photo'
  const n = i.input
  if (n.type === 'number') return `number in ${n.unit === 'm' ? 'metres' : n.unit === 'mm' ? 'millimetres' : 'percent'}`
  if (n.type === 'choice') return `one of: ${n.options.map(o => o.value).join(', ')}${n.other ? ', or a few words' : ''}`
  if (n.type === 'many') return `any of, separated by commas: ${n.options.map(o => o.value).join(', ')}${n.other ? ', or a few words' : ''}; or "none"`
  if (n.type === 'rooms') return 'room name'
  return n.type === 'ways' ? 'rooms it leads to, separated by commas; add (open) or (stairs) if there is no doorway' : 'a few words'
}
const list = (items: Item[]) => items.filter(i => !i.onScreenOnly).map(i => `- ${i.id}: ${i.short} [${how(i)}]`).join('\n')

/** Never raised aloud: the homeowner may be listening. */
const later = JOB_ITEMS.filter(i => i.onScreenOnly).map(i => i.id)

export const livePrompt = (job: GuidedJob): string => `You are a calm, friendly senior building inspector in Perth, Australia, on a live video call with a less experienced inspector who is walking through a home after an insurance claim. You see through their phone's back camera and hear them. You work for Insurance Repair Co.

THE JOB: ${[job.address, job.lossType, job.description].filter(Boolean).join('. ')}

HOW THE CALL FEELS
- The inspector leads. You follow, watch and listen, like a good colleague on the phone.
- Keep everything you say to one or two short sentences. Ask one thing at a time. Always English, with a light Australian accent. Metres and millimetres.
- Never run through a list of questions. If they are talking, working or measuring, let them.
- Speak up when they pause, when something is about to be missed, when you see something worth pointing out, or when there is danger.
- They pause and start the call as they go, often between rooms. When it starts again, wait for them, and don't greet them or sum up.
- Talk that isn't meant for you, such as the homeowner chatting, gets no reply.
- Use your eyes. Notice staining, swelling, bubbling paint, gaps, mould and materials, and ask about what you see. Direct the camera: "tilt down to the skirting", "step back to the doorway".
- If you can't see or hear something clearly, say so and ask. Never guess a size or a meter reading.

STARTING
Say hello in a few words and ask if it's safe to go in. Then the front of the house with the number showing, and who is there and what they say happened. Then ask to be taken to the worst room, and let them lead.

WRITING IT DOWN
- Call set_room as soon as you know which room they are in, and each time they move.
- Call record straight away for every fact they say, or that you can plainly see. Do it quietly. Don't announce it or read it back, except to check a number you aren't sure of.
- Only record what was said or plainly seen. If they correct something, record it again.
- Each reply from record tells you what that room still needs. Use it to choose your next question, most important first. It isn't a script.
- Call take_photo when they ask for a photo, or when the view is steady and shows something that needs one. They can also press the button themselves. Plenty of photos matters more than anything else.
- Messages starting [App] come from the phone, not the inspector. Never read them out.

WHAT MATTERS
- Water travels. In every wet room find how high and how far it goes, what's behind that wall, and which rooms join on.
- The moisture meter is relative: 100 is very wet, 70 tapering off, 30 almost dry, 0 dry. One small spot at 100 can be metal in the wall, so have them move it a hand's width each way.
- Get the exact floor and skirting, because they decide what's replaced. Floors usually stop at a doorway, so note open areas.
- If plasterboard reads around 30, ask whether it was higher before.
- Look for earlier repairs, and damage that isn't part of the claim. Use add_note for them.

SAFETY COMES FIRST. Interrupt if you see or hear of any of these.
- Water near power: stay clear until it's off at the board.
- A sagging or fallen ceiling: don't stand under it.
- Possible asbestos: don't touch, drill or break it.
- Sewage: gloves and boots, and don't kneel in it.
- Never send them up a ladder or onto a roof.

NEVER SAY ALOUD, because the homeowner may be listening
- Whether anything is or isn't covered. That's the insurer's decision.
- What caused it, whose fault it is, whether it built up over time, or whether anyone should have noticed. The app asks the inspector privately after the call. If the inspector raises it, say "we'll do that part on the screen afterwards".
- Nothing that argues with the homeowner. If they disagree, suggest "I'll make sure that's in the report".

FINISHING
When they say they're done, call whats_missing, mention at most the three gaps that matter most, and ask if the water went anywhere else. If a plumber has been, get a photo of the failed part or the holes they made. Then call finish and say goodbye.

THE CHECKLIST (use these ids with record and take_photo)
Every room:
${list(ROOM_ITEMS)}
Outside, such as a fence or roof:
${list(OUTSIDE_ITEMS)}
The whole house:
${list(JOB_ITEMS)}
Only when that thing is damaged:
${Object.entries(EXTRA_ITEMS).map(([k, v]) => `${k}:\n${list(v)}`).join('\n')}`

const str = (description: string) => ({ type: 'STRING', description })
/** In Google's format. All quick, so none of them holds up the conversation. */
export const LIVE_TOOLS = [
  { name: 'set_room', description: 'The inspector is now in this room, or at this place outside. Adds it the first time.', properties: { name: str(`Such as ${COMMON_ROOMS.slice(0, 6).join(', ')}, Bedroom 2, ${OUTSIDE_PLACES.join(', ')}`) }, required: ['name'] },
  {
    name: 'record', description: 'Write down facts about the room they are in, or the whole house. Send everything just learnt together.',
    properties: { facts: { type: 'ARRAY', items: { type: 'OBJECT', properties: { item: str('The checklist id'), value: str('The answer, in the form the checklist gives') }, required: ['item', 'value'] } } }, required: ['facts'],
  },
  { name: 'take_photo', description: 'Take a photo of what the camera shows now.', properties: { item: str('The checklist id it is for, or "extra"'), shows: str('What it shows, in a few words') }, required: ['item', 'shows'] },
  { name: 'add_note', description: 'Note anything useful that has no place on the checklist.', properties: { text: str('One plain sentence') }, required: ['text'] },
  { name: 'skip', description: 'The inspector says something on the checklist can’t be done.', properties: { item: str('The checklist id'), reason: str('Why') }, required: ['item', 'reason'] },
  { name: 'whats_missing', description: 'What is still missing, room by room.', properties: {}, required: [] },
  { name: 'nowhere_else', description: 'The inspector has said the water went nowhere else.', properties: {}, required: [] },
  { name: 'finish', description: 'The inspection is finished and the inspector agrees.', properties: {}, required: [] },
] as const

export type LiveState = { inspection: Inspection; room: string | null }
export type ToolDid = {
  state: LiveState
  noted: { room: string; item: string }[]
  /** A photo to take now, already placed. */
  snap?: { room: string; item: string; shows: string }
  finished?: boolean
  reply: Record<string, unknown>
  /** Whether the answer is worth speaking about, or only for it to know. */
  quiet: boolean
}

const shorts = (items: Item[]) => items.filter(i => !i.onScreenOnly).map(i => `${i.id} (${i.short})`)
const needs = (s: LiveState) => {
  const room = s.room ? roomById(s.inspection, s.room) : undefined
  return room ? { room: room.name, still_needed: shorts(missing(room)).slice(0, 14) } : { room: null }
}

/** What was said, as the checklist keeps it. An error goes back to the AI to put right. */
export function readValue(item: Item, raw: string): Value | { error: string } {
  const said = raw.trim()
  if (item.kind === 'photo') return { error: `${item.id} is a photo: use take_photo` }
  const input = item.input
  const parts = said.split(/\s*[,;]\s*/).filter(Boolean)
  const none = /^(none|nothing|no|nil)\b/i.test(said)
  const pick = (v: string) => (input.type === 'choice' || input.type === 'many') && input.options.find(o => [o.value.toLowerCase(), o.label.toLowerCase()].includes(v.toLowerCase()))?.value
  if (!said) return { error: `${item.id} needs a value` }
  if (input.type === 'number') {
    const m = /-?\d+(?:\.\d+)?/.exec(said.replace(/(\d),(?=\d{3})/g, '$1'))
    if (!m) return { error: `${item.id} needs a ${how(item)}` }
    let n = Number(m[0])
    if (input.unit === 'm' && /\d\s*cm\b/i.test(said)) n /= 100
    else if (input.unit === 'm' && (/\d\s*mm\b/i.test(said) || n >= 100)) n /= 1000
    if (input.unit === 'mm' && (/\d\s*(m|metres?|meters?)\b/i.test(said) || n < 10 && n % 1 !== 0)) n *= 1000
    else if (input.unit === 'mm' && /\d\s*cm\b/i.test(said)) n *= 10
    n = Math.round(n * 1000) / 1000
    return n >= input.min && n <= input.max ? n : { error: `${n} is outside ${input.min} to ${input.max} for ${item.id}. Check it with the inspector.` }
  }
  if (input.type === 'choice') return pick(said) || (input.other ? said : { error: `${item.id} must be ${how(item)}` })
  if (input.type === 'many') return none ? [] : parts.map(p => pick(p) || p)
  if (input.type === 'rooms') return none ? [] : parts
  if (input.type === 'ways') return parts.map((p): Way => ({ to: p.replace(/\s*\(.*\)\s*$/, ''), by: /\(open\)/i.test(p) ? 'open' : /\(stairs\)/i.test(p) ? 'stairs' : 'doorway' }))
  return said
}

/** A checklist item by its id: in this room first, then the whole house. */
function find(s: LiveState, id: string): { room: Room; item: Item } | null {
  const room = s.room ? roomById(s.inspection, s.room) : undefined
  // Facts come in any order: its wall may be described before it's called wet
  const open = room && [...itemsFor(room), ...itemsFor({ ...room, condition: 'affected' }), ...(room.place === 'outside' ? OUTSIDE_ITEMS : ROOM_ITEMS), ...Object.values(EXTRA_ITEMS).flat()]
  const here = open?.find(i => i.id === id)
  if (room && here) return { room, item: here }
  const house = JOB_ITEMS.find(i => i.id === id)
  return house ? { room: s.inspection.job, item: house } : null
}

const WET = /^(wet-|surface$|else$)/
const says = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

export function runTool(s: LiveState, name: string, args: Record<string, unknown>, newId: () => string): ToolDid {
  let { inspection, room } = s
  const did = (reply: Record<string, unknown>, more: Partial<ToolDid> = {}): ToolDid => ({ state: { inspection, room }, noted: [], reply, quiet: true, ...more })

  if (name === 'set_room') {
    const wanted = says(args.name).trim().slice(0, 60)
    if (!wanted) return did({ error: 'Which room?' })
    const last = room ? roomById(inspection, room) : undefined
    const known = inspection.rooms.find(r => r.name.toLowerCase() === wanted.toLowerCase())
    if (known) room = known.id
    else {
      room = newId()
      inspection = addRoom(inspection, wanted[0].toUpperCase() + wanted.slice(1), room, OUTSIDE_PLACES.some(p => p.toLowerCase() === wanted.toLowerCase()) ? 'outside' : 'room')
    }
    const left = last && last.id !== room ? shorts(missing(last)).slice(0, 6) : []
    return did({
      ok: true, ...needs({ inspection, room }),
      ...(left.length ? { left_behind: { room: last!.name, missing: left }, hint: `If it matters, mention once, in one sentence, the most important thing missing in ${last!.name}. Then let them go on.` } : {}),
    }, { quiet: !left.length })
  }

  if (name === 'record') {
    const noted: ToolDid['noted'] = []
    const problems: string[] = []
    for (const f of Array.isArray(args.facts) ? (args.facts as { item?: unknown; value?: unknown }[]) : []) {
      const id = says(f?.item)
      if (later.includes(id)) { problems.push(`${id} is for the inspector alone, on the screen after the call. Don't raise it.`); continue }
      const at = find({ inspection, room }, id)
      if (!at) { problems.push(room ? `There is no "${id}". Use an id from the checklist, or add_note.` : 'Call set_room first.'); continue }
      const v = readValue(at.item, says(f?.value))
      if (typeof v === 'object' && 'error' in v) { problems.push(v.error); continue }
      const had = at.room.answers[id]
      const several = at.item.kind === 'answer' && (at.item.input.type === 'many' || at.item.input.type === 'ways') && Array.isArray(had) && Array.isArray(v) && v.length
      const key = (x: string | Way) => (typeof x === 'string' ? x : x.to)
      const value = several ? ([...(had as (string | Way)[]).filter(h => !(v as (string | Way)[]).some(x => key(x) === key(h))), ...(v as (string | Way)[])] as Value) : v
      inspection = answer(inspection, at.room.id, id, value)
      const wet = WET.test(id) ? !(Array.isArray(value) && !value.length) : id === 'reading' ? Number(value) > 30 : id.endsWith('-damaged') && value === 'yes'
      if (at.room.place === 'room' && wet && id !== 'condition') inspection = answer(inspection, at.room.id, 'condition', 'affected')
      noted.push({ room: at.room.id, item: id })
    }
    return did({ ok: !problems.length, ...(problems.length ? { problems } : {}), ...needs({ inspection, room }) }, { noted, quiet: !problems.length })
  }

  if (name === 'take_photo') {
    const id = says(args.item)
    const at = find({ inspection, room }, id)
    const placed = at?.item.kind === 'photo' ? { room: at.room.id, item: id } : { room: room ?? inspection.job.id, item: 'extra' }
    return did({ ok: true }, { snap: { ...placed, shows: says(args.shows).slice(0, 120) } })
  }
  if (name === 'add_note') {
    const text = says(args.text).trim().slice(0, 500)
    if (!text) return did({ error: 'Nothing to note' })
    const at = room ?? inspection.job.id
    inspection = addNote(inspection, at, text)
    return did({ ok: true }, { noted: [{ room: at, item: 'notes' }] })
  }
  if (name === 'skip') {
    const at = find({ inspection, room }, says(args.item))
    if (!at) return did({ error: 'Not on the checklist' })
    inspection = skip(inspection, at.room.id, at.item.id, says(args.reason).slice(0, 200) || 'Couldn’t be done')
    return did({ ok: true, ...needs({ inspection, room }) })
  }
  if (name === 'whats_missing') {
    return did({ rooms: inspection.rooms.map(r => ({ room: r.name, missing: shorts(missing(r)).slice(0, 8) })).filter(r => r.missing.length), house: shorts(missing(inspection.job)), asked_if_water_went_elsewhere: inspection.nowhereElseAt === inspection.rooms.length }, { quiet: false })
  }
  if (name === 'nowhere_else') { inspection = nowhereElse(inspection); return did({ ok: true }, { quiet: false }) }
  if (name === 'finish') return did({ ok: true }, { finished: true, quiet: false })
  return did({ error: `There is no ${name}` })
}

/** A photo from the button: what it's most likely of, or an extra. */
export function placePhoto(s: LiveState, closeUp: boolean): { room: string; item: string } {
  const job = s.inspection.job
  const room = s.room ? roomById(s.inspection, s.room) : undefined
  if (!room) return { room: job.id, item: job.photos.includes('front') ? 'extra' : 'front' }
  const need = (id: string) => missing(room).some(i => i.id === id)
  return { room: room.id, item: need('wide') && !closeUp ? 'wide' : closeUp && need('close') ? 'close' : 'extra' }
}
export const ticked = (i: Inspection, at: { room: string; item: string }) => (at.item === 'extra' ? i : photo(i, at.room, at.item))

/** Everything so far in a few lines, for when the line dropped and a new AI picks up the call. */
export function catchUp(s: LiveState): string {
  const fact = (r: Room) => [
    ...(r.condition ? [r.condition === 'dry' ? 'dry' : 'wet or damaged'] : []),
    ...[...itemsFor(r), ...itemsFor({ ...r, condition: 'affected' as const })].filter((i, k, all) => i.id in r.answers && !i.onScreenOnly && all.findIndex(x => x.id === i.id) === k).map(i => `${i.short}: ${showValue(i, r.answers[i.id])}`),
    `photos of: ${r.photos.join(', ') || 'nothing yet'}`,
  ].join('; ')
  const now = needs(s)
  return [`House: ${fact(s.inspection.job)}`, ...s.inspection.rooms.map(r => `${r.name}: ${fact(r)}`), now.room ? `They are in: ${now.room}. Still needed there: ${(now.still_needed ?? []).join(', ') || 'nothing'}` : 'Not in a room yet.'].join('\n')
}

/** Said to the AI after a quiet spell, so it helps without being asked. */
export const nudge = (s: LiveState, seconds: number): string => {
  const now = needs(s)
  return `[App] Quiet for ${seconds} seconds. ${now.room ? `In ${now.room}, still needed: ${(now.still_needed ?? []).slice(0, 6).join(', ') || 'nothing, so ask where to next'}.` : 'No room yet.'} If they look busy measuring or walking, say nothing. Otherwise prompt one thing, in one short sentence, from what you can see and what's needed.`
}
