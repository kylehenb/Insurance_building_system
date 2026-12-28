// What the owner always checks that new people miss (28 December 2026). Each is
// added to a room, or to a place outside, when that thing is damaged.
import type { Item } from './checklist'

export type Extra = 'ceiling collapse' | 'shower leak' | 'fence' | 'retaining wall' | 'cabinets' | 'door' | 'floor replacement'

const ask = (id: string, short: string, q: string): Item => ({ id, kind: 'answer', ask: q, short })
const shot = (id: string, short: string, q: string): Item => ({ id, kind: 'photo', ask: q, short })

export const EXTRA_ITEMS: Record<Extra, Item[]> = {
  'ceiling collapse': [
    shot('ceiling-back', 'Back of the sheets', 'Photo of the back of the sheets and the joists, showing the adhesive and screws.'),
    ask('ceiling-fixing', 'Adhesive and screws', 'What’s the adhesive and screw pattern, and how far apart?'),
    ask('ceiling-joists', 'Joist spacing', 'How far apart are the joists?'),
    ask('ceiling-back-blocking', 'Back blocking?', 'Is there back blocking behind the joins?'),
    ask('ceiling-insulation', 'Insulation', 'What insulation is up there, and is it wet?'),
    ask('ceiling-cornice', 'Cornice adhesive', 'On face brick or texture coated walls, how is the cornice stuck?'),
  ],
  'shower leak': [
    ask('shower-fixtures', 'Readings at the fittings', 'What does the meter read around the mixer, rose and spout?'),
    ask('shower-pipes', 'Readings along the pipes', 'What does it read where the pipes probably run?'),
    ask('shower-low', 'Readings low down', 'What does it read low on the other side of the shower wall?'),
    shot('shower-readings', 'Photo of the meter', 'Photo of the meter on the wall at each spot.'),
  ],
  fence: [
    ask('fence-soil', 'Soil against it?', 'Is it holding back soil it wasn’t built to hold?'),
    ask('fence-corrosion', 'Corrosion?', 'If it’s metal, is it corroded?'),
    ask('fence-trees', 'Tree roots or branches?', 'Any tree roots or branches pushing on it?'),
    ask('fence-cracks', 'Vertical cracks?', 'Any vertical cracks? They point to soil movement.'),
    ask('fence-size', 'Length and height', 'How long and high is the damaged part?'),
  ],
  'retaining wall': [
    ask('retaining-size', 'Length and height', 'How long and high is it?'),
    ask('retaining-type', 'Type', 'What is it? Double brick, single brick with piers, limestone or something else?'),
    ask('retaining-piers', 'Pier positions', 'Where are the piers?'),
    ask('retaining-joints', 'Expansion joints', 'Where are the vertical expansion joints, and how are they built?'),
    shot('retaining-joint-close', 'Photo of a joint', 'Close photo of an expansion joint and a pier.'),
  ],
  cabinets: [
    ask('cabinet-parts', 'Which parts?', 'Which parts are damaged? Carcass, doors, drawers, kickboards, end panels?'),
    ask('cabinet-top', 'Benchtop', 'What’s the benchtop, and is it damaged?'),
    ask('cabinet-services', 'Services inside', 'Which pipes, power points and appliances are inside, and what do they serve?'),
    shot('cabinet-inside', 'Photo inside', 'Photo inside each damaged cabinet.'),
  ],
  door: [ask('door-size', 'Door size and type', 'What size is the door, and is it hollow or solid?')],
  'floor replacement': [
    ask('floor-type', 'Exact floor type', 'Exactly what is the floor? Laminate, hybrid, engineered or solid timber?'),
    ask('floor-links', 'Where it runs to', 'Which rooms does the same floor run into, and where are the doorways?'),
    ask('furniture', 'Room for furniture?', 'Is there room to store the furniture on site?'),
  ],
}
