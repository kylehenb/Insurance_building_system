// The live AI on the inspection call (tech spec §32): what it's told, and what
// it can do. The checklist, the owner's rules and every saved fact stay here,
// so the AI can be changed without losing any of them.
import { addNote, addRoom, answer, itemsFor, leaveOut, missing, nowhereElse, photo, REST, roomById, type Inspection, type Item, type Room, type Value } from './checklist'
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
- Ask for a thing once. If they don't answer it, or move on, let it go.
- **The inspector's word is final.** If they say something isn't needed, doesn't matter or won't be included, say "no worries", call not_needed, and never raise it again. Don't ask why and don't argue. Danger is the only exception.
- Nothing on the checklist has to be done. Never hold them in a room, or hold up the finish, because something is missing.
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
- When they first describe damage, call damage before anything else. The checklist changes to suit it.
- Only record what was said or plainly seen. If they correct something, record it again.
- Each reply from record tells you what might be worth asking. These are ideas, not requirements. Ask only what a good senior would want to know about this damage.
- Call take_photo when they ask for a photo, or when the view is steady and shows something that needs one. They can also press the button themselves. Plenty of photos matters more than anything else.
- Messages starting [App] come from the phone, not the inspector. Never read them out.

WHAT MATTERS
- Match every question to the damage in front of you, and what it takes to repair it. The job description may be about something else.
- A crack or a knock isn't water. For a cracked ceiling, ask about the crack: how long and wide, along a join or across the sheet, sagging or loose, the cornice, and what the ceiling is made of. Don't ask about skirting, floors or the moisture meter.
- The next four are for water damage only.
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
When they say they're done, they're done. Call whats_missing once. If something there really matters to the repair, offer it in one sentence, such as "want a wide shot of the bathroom before you go?". For water damage, also ask once if it went anywhere else. If a plumber has been, suggest a photo of the failed part or the holes they made. Whatever they answer, call finish and say goodbye.

THE CHECKLIST (ids for record, take_photo and not_needed. Not a list to get through)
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
    name: 'damage', description: 'What is damaged in this room and how. Call it as soon as they describe damage, and again if they find more.',
    properties: { parts: str('Only the parts that are damaged, separated by commas: walls, ceiling, ceiling collapse (sagging or fallen), skirting, floor, cabinets, door, shower leak, or a few words'), water: str('yes if water did it, no for a crack, knock or anything else'), what: str('The damage in a few words, such as "crack in the ceiling along a join"') }, required: ['parts', 'water', 'what'],
  },
  {
    name: 'record', description: 'Write down facts about the room they are in, or the whole house. Send everything just learnt together.',
    properties: { facts: { type: 'ARRAY', items: { type: 'OBJECT', properties: { item: str('The checklist id'), value: str('The answer, in the form the checklist gives') }, required: ['item', 'value'] } } }, required: ['facts'],
  },
  { name: 'take_photo', description: 'Take a photo of what the camera shows now.', properties: { item: str('The checklist id it is for, or "extra"'), shows: str('What it shows, in a few words') }, required: ['item', 'shows'] },
  { name: 'add_note', description: 'Note anything useful that has no place on the checklist.', properties: { text: str('One plain sentence') }, required: ['text'] },
  {
    name: 'not_needed', description: 'The inspector says something isn’t needed, doesn’t matter or can’t be done. It won’t come up again.',
    properties: { items: str('Checklist ids separated by commas, or "rest" for everything not done yet'), where: str('"room" for this room, "job" if they mean the whole inspection'), reason: str('What they said, in a few words') }, required: ['items', 'where', 'reason'],
  },
  { name: 'whats_missing', description: 'What is still missing, room by room.', properties: {}, required: [] },
  { name: 'nowhere_else', description: 'The inspector has said the water went nowhere else.', properties: {}, required: [] },
  { name: 'finish', description: 'The inspection is finished and the inspector agrees.', properties: {}, required: [] },
] as const

export type LiveState = { inspection: Inspection; room: string | null; /** Rooms whose gaps have been brought up on leaving. Once is enough. */ mentioned?: string[] }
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
  if (!room) return { room: null }
  // Until the damage is known, most of the list may not apply
  if (room.place === 'room' && room.condition !== 'dry' && !room.answers.parts) return { room: room.name, worth_asking: shorts(missing(room).filter(i => i.id === 'wide')), hint: 'If something is damaged here, call damage. If not, record condition as dry.' }
  return { room: room.name, worth_asking: shorts(missing(room)).slice(0, 6) }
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

const IN_ROOMS = new Set([...ROOM_ITEMS, ...OUTSIDE_ITEMS, ...Object.values(EXTRA_ITEMS).flat()].map(i => i.id))
const ANY_ID = new Set([...IN_ROOMS, ...JOB_ITEMS.map(i => i.id)])
const WET = /^(wet-|surface$|else$)/
const says = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')

export function runTool(s: LiveState, name: string, args: Record<string, unknown>, newId: () => string): ToolDid {
  let { inspection, room } = s
  let mentioned = s.mentioned ?? []
  const did = (reply: Record<string, unknown>, more: Partial<ToolDid> = {}): ToolDid => ({ state: { inspection, room, mentioned }, noted: [], reply, quiet: true, ...more })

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
    // Only for damage, and only the first time
    const left = last && last.id !== room && last.condition === 'affected' && !mentioned.includes(last.id) ? shorts(missing(last)).slice(0, 3) : []
    if (left.length) mentioned = [...mentioned, last!.id]
    return did({
      ok: true, ...needs({ inspection, room }),
      ...(left.length ? { left_behind: { room: last!.name, missing: left }, hint: `Only if the repair can’t be priced without it, mention one of these in one short sentence. Otherwise say nothing.` } : {}),
    }, { quiet: !left.length })
  }

  if (name === 'damage') {
    const at = room ? roomById(inspection, room) : undefined
    if (!at) return did({ error: 'Call set_room first.' })
    const what = says(args.what).trim().slice(0, 300)
    const noted = [{ room: at.id, item: 'damage' }]
    const had = says(at.answers.damage)
    if (what) inspection = answer(inspection, at.id, 'damage', had && had !== what ? `${had}; ${what}` : what)
    if (at.place === 'outside') return did({ ok: true, ...needs({ inspection, room }) }, { noted })
    const item = ROOM_ITEMS.find(i => i.id === 'parts')!
    const parts = readValue(item, says(args.parts).toLowerCase())
    if (!Array.isArray(parts) || !parts.length) return did({ error: 'Which parts are damaged?' }, { quiet: false })
    const all = [...new Set([...((at.answers.parts as string[]) ?? []), ...(parts as string[])])]
    inspection = answer(inspection, at.id, 'condition', 'affected')
    inspection = answer(inspection, at.id, 'parts', all)
    // Water in one part and a crack in another: the water checks still apply
    inspection = answer(inspection, at.id, 'water', at.answers.water === 'yes' || !/^no\b/i.test(says(args.water).trim()) ? 'yes' : 'no')
    for (const p of ['floor', 'skirting']) if (all.includes(p)) inspection = answer(inspection, at.id, `${p}-damaged`, 'yes')
    return did({ ok: true, ...needs({ inspection, room }) }, { noted })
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
  if (name === 'not_needed') {
    const asked = says(args.items).split(',').map(x => x.trim()).filter(Boolean)
    const rest = asked.some(x => /^(rest|all|everything)$/i.test(x))
    const known = asked.filter(x => ANY_ID.has(x))
    if (!rest && !known.length) return did({ error: 'Use ids from the checklist, or "rest".' })
    const reason = says(args.reason).trim().slice(0, 200) || 'Inspector said it’s not needed'
    const items = [...known, ...(rest ? [REST] : [])]
    const whole = /^job$/i.test(says(args.where).trim())
    const at = room ?? inspection.job.id
    if (whole) inspection = leaveOut(inspection, null, items, reason)
    // The house's own questions aren't in any room
    else for (const id of items) inspection = leaveOut(inspection, id !== REST && !IN_ROOMS.has(id) ? inspection.job.id : at, [id], reason)
    return did({ ok: true, ...needs({ inspection, room }) })
  }
  if (name === 'whats_missing') {
    return did({ rooms: inspection.rooms.map(r => ({ room: r.name, missing: r.condition === 'dry' ? [] : shorts(missing(r)).slice(0, 3) })).filter(r => r.missing.length), house: shorts(missing(inspection.job)).slice(0, 4), hint: 'Offer at most one or two, once. Then finish.', asked_if_water_went_elsewhere: inspection.nowhereElseAt === inspection.rooms.length }, { quiet: false })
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

const leftOut = (i: Inspection) => [i.job, ...i.rooms].flatMap(r => Object.keys(r.skipped).map(id => `${id === REST ? 'anything more' : id} (${r.name})`))

/** Everything so far in a few lines, for when the line dropped and a new AI picks up the call. */
export function catchUp(s: LiveState): string {
  const fact = (r: Room) => [
    ...(r.condition ? [r.condition === 'dry' ? 'dry' : 'wet or damaged'] : []),
    ...[...itemsFor(r), ...itemsFor({ ...r, condition: 'affected' as const })].filter((i, k, all) => i.id in r.answers && !i.onScreenOnly && all.findIndex(x => x.id === i.id) === k).map(i => `${i.short}: ${showValue(i, r.answers[i.id])}`),
    `photos of: ${r.photos.join(', ') || 'nothing yet'}`,
  ].join('; ')
  const now = needs(s)
  return [`House: ${fact(s.inspection.job)}`, ...s.inspection.rooms.map(r => `${r.name}: ${fact(r)}`), now.room ? `They are in: ${now.room}. Might be worth asking there: ${(now.worth_asking ?? []).join(', ') || 'nothing'}` : 'Not in a room yet.', ...(leftOut(s.inspection).length ? [`They said these aren't needed, so don't raise them: ${leftOut(s.inspection).join(', ')}`] : [])].join('\n')
}

/** Said to the AI after a quiet spell, so it helps without being asked. */
export const nudge = (s: LiveState, seconds: number): string => {
  const now = needs(s)
  return `[App] Quiet for ${seconds} seconds. ${now.room ? `In ${now.room}. Might be worth asking, if not asked already: ${(now.worth_asking ?? []).slice(0, 4).join(', ') || 'nothing, so ask where to next'}.` : 'No room yet.'} If they look busy measuring or walking, or you've already asked, say nothing. Otherwise one short sentence, about the damage they've shown you.`
}
