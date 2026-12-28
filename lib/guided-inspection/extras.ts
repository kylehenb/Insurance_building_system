// What the owner always checks that new people miss (28 December 2026). Each is
// added to a room, or to a place outside, when that thing is damaged.
import { choice, many, text, YES_NO, type Input, type Item } from './items'

export type Extra = 'ceiling collapse' | 'shower leak' | 'fence' | 'retaining wall' | 'cabinets' | 'door' | 'floor replacement'

const ask = (id: string, short: string, q: string, input: Input = text()): Item => ({ id, kind: 'answer', ask: q, short, input })
const reading: Input = { type: 'number', unit: '%', min: 0, max: 100 }
const shot = (id: string, short: string, q: string): Item => ({ id, kind: 'photo', ask: q, short, several: true })

export const EXTRA_ITEMS: Record<Extra, Item[]> = {
  'ceiling collapse': [
    shot('ceiling-back', 'Back of the sheets', 'Photo of the back of the sheets and the joists, showing the adhesive and screws.'),
    ask('ceiling-fixing', 'Adhesive and screws', 'What’s the adhesive and screw pattern, and how far apart?'),
    ask('ceiling-joists', 'Joist spacing', 'How far apart are the joists?'),
    ask('ceiling-back-blocking', 'Back blocking?', 'Is there back blocking behind the joins?', YES_NO),
    ask('ceiling-insulation', 'Insulation', 'What insulation is up there, and is it wet?', text('None')),
    ask('ceiling-cornice-shape', 'Cornice size and shape', 'What size and shape is the cornice?'),
    ask('ceiling-cornice', 'Cornice adhesive', 'On face brick or texture coated walls, how is the cornice stuck?', text('Not on brick or texture')),
  ],
  'shower leak': [
    ask('shower-fixtures', 'Readings at the fittings', 'Highest reading around the mixer, rose and spout?', reading),
    ask('shower-pipes', 'Readings along the pipes', 'Highest reading where the pipes probably run?', reading),
    ask('shower-low', 'Readings low down', 'Highest reading low on the other side of the shower wall?', reading),
    shot('shower-readings', 'Meter at the shower', 'Photo of the meter on the wall at each spot.'),
  ],
  fence: [
    ask('fence-soil', 'Soil against it?', 'Is it holding back soil it wasn’t built to hold?', YES_NO),
    ask('fence-corrosion', 'Corrosion?', 'If it’s metal, is it corroded?', choice('Yes', 'No', 'Not metal')),
    ask('fence-trees', 'Tree roots or branches?', 'Any tree roots or branches pushing on it?', text('No')),
    ask('fence-cracks', 'Vertical cracks?', 'Any vertical cracks? They point to soil movement.', YES_NO),
    ask('fence-size', 'Length and height', 'How long and high is the damaged part?'),
  ],
  'retaining wall': [
    ask('retaining-size', 'Length and height', 'How long and high is it?'),
    ask('retaining-type', 'Type', 'What is it? Double brick, single brick with piers, limestone or something else?', choice('Double brick', 'Single brick with piers', 'Limestone', 'Concrete panels', 'Timber')),
    ask('retaining-piers', 'Pier positions', 'Where are the piers?', text('No piers')),
    ask('retaining-joints', 'Expansion joints', 'Where are the vertical expansion joints, and how are they built?', text('None')),
    shot('retaining-joint-close', 'Photo of a joint', 'Close photo of an expansion joint and a pier.'),
  ],
  cabinets: [
    ask('cabinet-parts', 'Cabinet parts', 'Which parts are damaged? Carcass, doors, drawers, kickboards, end panels?', many('None', 'Carcass', 'Doors', 'Drawers', 'Kickboards', 'End panels')),
    ask('cabinet-top', 'Benchtop', 'What’s the benchtop, and is it damaged?'),
    ask('cabinet-services', 'Services inside', 'Which pipes, power points and appliances are inside, and what do they serve?', text('None')),
    shot('cabinet-inside', 'Inside the cabinets', 'Photo inside each damaged cabinet.'),
  ],
  door: [ask('door-size', 'Door size and type', 'What size is the door, and is it hollow or solid?')],
  'floor replacement': [
    ask('floor-links', 'Floor runs into', 'Which rooms does the same floor run into?', { type: 'rooms', none: 'Stops in here' }),
    ask('furniture', 'Room for furniture?', 'Is there room to store the furniture on site?', YES_NO),
  ],
}
