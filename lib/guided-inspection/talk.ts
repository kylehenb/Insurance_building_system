// What an inspector says while leading an inspection, and what it fills in.
// Offline the phone picks these out of free talk (lib/guided-voice/spot.ts);
// typed words go through the same reading (readTyped), so there's one way in.
import { answerPhrases, sayWhole, type AnswerKind, type Phrase } from '@/lib/guided-voice/answers'
import { COMMON_ROOMS } from './items'

export type Command = 'photo' | 'done' | 'missed' | 'wait' | 'skip' | 'yes' | 'no' | 'wrong' | 'note' | 'repeat' | 'safe'
export type Heard =
  | { type: 'answer'; item: string; value: string | number }
  /** Something else damaged: a value of the room's "else" question. */
  | { type: 'also'; value: string }
  | { type: 'surface'; value: string }
  | { type: 'room'; name: string }
  | { type: 'way'; to: string; open?: boolean }
  | { type: 'behind'; to: string }
  | { type: 'photo'; item: string }
  | { type: 'warn'; what: 'asbestos' | 'power' | 'ceiling' | 'sewage' }
  | { type: 'command'; name: Command }
  /** A number said with nothing to say what it measures. */
  | { type: 'number'; say: string }
  /** What's being measured, with no number yet. */
  | { type: 'measuring'; item: string }

type Token = Exclude<Heard, { type: 'number' | 'measuring' }> | { type: 'label'; item: string; after?: boolean } | { type: 'by' }

const ROOMS: Record<string, string[]> = {
  Kitchen: ['kitchen'], Bathroom: ['bathroom', 'main bathroom'], Ensuite: ['ensuite', 'on suite', 'en suite'], Toilet: ['toilet', 'powder room', 'w c'],
  Laundry: ['laundry'], Bedroom: ['bedroom', 'main bedroom', 'master bedroom'], Hallway: ['hallway', 'hall', 'passage', 'corridor'],
  'Living area': ['living area', 'living room', 'lounge', 'lounge room', 'family room'], Dining: ['dining room', 'dining area'], Study: ['study', 'office'],
  Robe: ['robe', 'walk in robe', 'wardrobe'], Garage: ['garage'], 'Bedroom 2': ['bedroom two', 'bedroom too', 'bedroom to', 'second bedroom'], 'Bedroom 3': ['bedroom three', 'third bedroom'], 'Bedroom 4': ['bedroom four', 'fourth bedroom'],
  Fence: ['fence'], 'Retaining wall': ['retaining wall'], Roof: ['roof'], Patio: ['patio'],
}
if (process.env.NODE_ENV === 'test' && COMMON_ROOMS.some(r => !ROOMS[r])) throw new Error('A usual room has no spoken name')

const INTO = ["i'm in the", 'i am in the', "we're in the", "i'm at the", 'this is the', 'now the', 'now in the', 'into the', 'going into the', 'next is the', 'next room is the', 'next room', 'moving to the', 'moving on to the', 'moving into the', 'onto the', 'back in the', 'back to the', 'heading to the', 'starting in the', "let's do the"]
const LEADS = ['door to the', 'doorway to the', 'leads to the', 'leads into the', 'opens to the', 'opens into the', 'opens onto the', 'joins the', 'goes through to the']
const BEHIND = ['other side is the', "other side's the", 'on the other side is the', 'backs onto the', 'behind it is the', "behind that's the", 'behind the wall is the', 'behind that wall is the']

const says = (token: Token, ...list: string[]) => list.map(say => ({ say, token }))
const is = (item: string, value: string | number, ...list: string[]) => says({ type: 'answer', item, value }, ...list)
const label = (item: string, ...list: string[]) => says({ type: 'label', item }, ...list)
/** Said after the number: "three metres long". */
const after = (item: string, ...list: string[]) => says({ type: 'label', item, after: true }, ...list)
const command = (name: Command, ...list: string[]) => says({ type: 'command', name }, ...list)
const each = (things: string[], states: string[]) => things.flatMap(t => states.map(s => `${t} ${s}`))
const BAD = ['is damaged', 'are damaged', "'s damaged", 'is swollen', 'are swollen', "'s swollen", 'swollen', 'damaged', 'is wet', 'are wet', 'is stuffed', 'is ruined', 'is water damaged']
const FINE = ['is fine', 'are fine', "'s fine", 'is okay', "'s okay", 'are okay', 'is not damaged', 'not damaged', "isn't damaged", 'is dry', "'s dry", 'looks fine', 'looks okay']
const join = (list: string[]) => list.map(s => s.replace(/ '/g, "'"))

const TALK: { say: string; token: Token }[] = [
  ...Object.entries(ROOMS).flatMap(([name, spoken]) => spoken.flatMap(r => [
    ...says({ type: 'room', name }, ...INTO.map(i => `${i} ${r}`), ...INTO.filter(i => i.endsWith(' the')).slice(0, 3).map(i => `${i.replace(/the$/, 'a')} ${r}`)),
    ...LEADS.flatMap(i => says({ type: 'way', to: name, open: /^(opens|joins)/.test(i) }, `${i} ${r}`)),
    // "There's a door to the hallway and one to the bedroom"
    ...says({ type: 'way', to: name }, `and one to the ${r}`, `another to the ${r}`),
    ...says({ type: 'behind', to: name }, ...BEHIND.map(i => `${i} ${r}`)),
  ])),
  ...says({ type: 'behind', to: 'Outside' }, 'other side is outside', 'on the other side is outside', "it's an outside wall", "it's an external wall", 'external wall', 'outside wall'),

  ...label('length', 'left wall', 'left hand wall', 'wall on the left', 'wall on my left', 'length', 'room length'),
  ...label('width', 'wall ahead', 'wall head', 'far wall', 'back wall', 'wall in front', 'wall straight ahead', 'width', 'room width'),
  ...label('ceiling', 'ceiling height', 'ceiling is', "ceiling's", 'ceilings are', 'height of the ceiling', 'ceiling'),
  ...label('reading', 'moisture reading', 'moisture reading is', 'moisture meter', 'meter reads', 'meter says', "meter's reading", 'reading is', 'reading of', "it's reading", "i'm getting", 'moisture is', "moisture's", 'moisture'),
  ...label('wet-height', 'wet height', 'up the wall', 'wet up to', 'up to', 'up to about', 'goes up', 'goes up to', 'wet up the wall', 'height of the wet', 'damage height', 'damage goes up'),
  ...label('wet-length', 'wet length', 'wet patch is', 'along the wall', 'wet for', 'runs for', 'length of the wet', 'damage runs', 'length of the damage'),
  ...after('wet-height', 'high', 'up the wall', 'in height', 'up from the floor'),
  ...after('wet-length', 'long', 'along the wall', 'along', 'in length', 'wide'),
  ...says({ type: 'by' }, 'by'),

  ...is('wall', 'brick', 'plastered brick', 'plaster brick', 'plaster on brick', 'solid plaster', 'brick wall', 'brick walls', 'double brick wall', 'hard plaster'),
  ...is('wall', 'plasterboard', 'plasterboard', 'plaster board', 'gyprock', 'jip rock', 'gyp rock', 'drywall', 'stud wall'),
  ...is('wall', 'tiles', 'tiled wall', 'tiled walls', 'walls are tiled', 'tiles on the wall', 'wall tiles'),
  ...is('skirting', 'mdf', 'm d f skirting', 'm d f skirtings', 'skirting is m d f', 'skirtings are m d f', "skirting's m d f"),
  ...is('skirting', 'timber', 'timber skirting', 'timber skirtings', 'skirting is timber', 'skirtings are timber', "skirting's timber", 'pine skirting'),
  ...is('skirting', 'tiles', 'tiled skirting', 'tile skirting', 'skirting tiles'),
  ...is('skirting', 'none', 'no skirting', 'no skirtings'),
  ...is('skirting-damaged', 'yes', ...join(each(['skirting', 'skirtings', 'skirting board'], BAD))),
  ...is('skirting-damaged', 'no', ...join(each(['skirting', 'skirtings', 'skirting board'], FINE))),
  ...is('floor', 'tiles', 'tiled floor', 'tiled floors', 'floor tiles', 'floor is tiled', "floor's tiled", 'tiles on the floor', 'tile floor'),
  ...is('floor', 'carpet', 'carpet', 'carpeted', 'carpet floor'),
  ...is('floor', 'laminate', 'laminate', 'laminate floor', 'laminate flooring'),
  ...is('floor', 'hybrid', 'hybrid', 'hybrid floor', 'hybrid flooring'),
  ...is('floor', 'vinyl', 'vinyl', 'vinyl floor', 'vinyl planks'),
  ...is('floor', 'engineered timber', 'engineered timber', 'engineered floor', 'engineered flooring'),
  ...is('floor', 'solid timber', 'solid timber', 'timber floor', 'timber floors', 'floorboards', 'jarrah floor', 'jarrah floors'),
  ...is('floor', 'concrete', 'concrete floor', 'bare concrete'),
  ...is('floor-damaged', 'yes', ...join(each(['floor', 'flooring', 'carpet', 'laminate', 'floorboards'], [...BAD, 'is lifting', "'s lifting", 'is cupping', 'has lifted', 'is buckled']))),
  ...is('floor-damaged', 'no', ...join(each(['floor', 'flooring', 'carpet', 'tiles', 'floorboards'], FINE))),
  ...is('condition', 'dry', "it's dry", 'all dry', "it's all dry", 'no damage', "there's no damage", 'nothing in here', 'this room is dry', 'this one is dry', 'everything is dry', 'dry in here', 'no water in here'),
  ...is('condition', 'affected', "it's wet", "it's damaged", "it's wet in here", 'wet wall', 'wall is wet', "wall's wet", 'water damage', 'the wall is damaged', 'wall is damaged'),
  ...is('spread', 'yes', 'still high', 'still wet either side', 'still wet both sides'),
  ...is('spread', 'no', 'dry either side', 'dry both sides', 'just that spot'),

  ...says({ type: 'surface', value: 'blistering' }, 'blistering', 'blistered', 'bubbling', 'bubbled', 'paint is bubbling'),
  ...says({ type: 'surface', value: 'peeling' }, 'peeling', 'flaking', 'paint is peeling'),
  ...says({ type: 'surface', value: 'staining' }, 'staining', 'stained', 'water stain', 'water stains', 'stain on the wall'),
  ...says({ type: 'surface', value: 'mould' }, 'mould', 'mold', 'mouldy', 'moldy'),
  ...says({ type: 'also', value: 'ceiling collapse' }, 'ceiling is sagging', "ceiling's sagging", 'ceiling has come down', "ceiling's come down", 'ceiling has collapsed', 'ceiling collapsed', 'sagging ceiling', 'ceiling is falling', 'fallen ceiling'),
  ...says({ type: 'also', value: 'ceiling stain' }, 'stain on the ceiling', 'ceiling is stained', "ceiling's stained", 'stained ceiling', 'ceiling stain'),
  ...says({ type: 'also', value: 'shower leak' }, 'shower is leaking', "shower's leaking", 'leaking shower', 'shower leak', 'bath is leaking', 'leak in the shower', 'leaking from the shower'),
  ...says({ type: 'also', value: 'cabinets' }, ...join(each(['cabinet', 'cabinets', 'cupboard', 'cupboards', 'vanity', 'kickboards', 'kickboard'], BAD))),
  ...says({ type: 'also', value: 'door' }, ...join(each(['door', 'doors', 'door frame'], BAD))),

  ...says({ type: 'photo', item: 'wide' }, 'wide shot', 'wide photo', 'photo from the door', 'photo from the doorway', 'whole room', 'photo of the room'),
  ...says({ type: 'photo', item: 'wide-back' }, 'opposite corner', 'photo from the corner', 'photo back at the door', 'looking back at the door'),
  ...says({ type: 'photo', item: 'close' }, 'close up', 'close shot', 'close photo', 'photo of the damage', 'photo up close'),
  ...says({ type: 'photo', item: 'meter' }, 'photo of the meter', 'photo of the reading', 'photo of the moisture meter'),
  ...command('photo', 'take a photo', 'take photo', 'take the photo', 'take a picture', 'photo', 'take that', 'snap', 'photo of that', 'photo of this', 'get a photo', 'another photo', 'ready'),
  ...command('done', "that's everything", "that's it", "i'm done", 'all done', "i'm finished", "we're done", "that's all", 'finished here', 'done here', "that's the lot"),
  ...command('missed', 'what have i missed', 'what did i miss', 'have i missed anything', 'did i miss anything', "what's left", 'what else do you need', 'anything else', "what's next", 'what next', 'what now'),
  ...command('wait', 'hang on', 'hold on', 'wait a minute', 'wait a second', 'give me a minute', 'give me a second', 'one second', 'one sec', 'just a minute', 'just a second', 'just a sec'),
  ...command('skip', 'skip that', 'skip it', "can't get to it", "can't do that", "can't get that", "can't reach it", 'not possible', 'leave that', 'move on'),
  ...command('repeat', 'say that again', 'repeat that', 'what was that', 'say again', 'pardon'),
  ...command('safe', "it's safe", 'all safe', "it's all safe", 'safe to go in', 'safe to enter', 'looks safe', 'all clear', 'all good', "it's fine"),
  ...command('yes', 'yes', 'yeah', 'yep', 'yes it is', 'correct', "that's right"),
  ...command('no', 'no', 'nah', 'nope', 'no it is not', "it didn't", 'nowhere else'),
  ...command('note', 'make a note', 'take a note', 'note that', 'for the notes', 'write that down', 'write down'),
  ...command('wrong', "that's wrong", "no that's wrong", 'wrong', "that's not right", "no that's not right"),
  ...says({ type: 'warn', what: 'asbestos' }, 'asbestos', 'as bestos', 'might be asbestos'),
  ...says({ type: 'warn', what: 'power' }, 'water near the power', 'power point is wet', 'water in the light', 'water in the lights', 'wet power point', 'water near the switchboard'),
  ...says({ type: 'warn', what: 'sewage' }, 'sewage', 'sewerage'),
]

const NUMBER_KINDS: Record<'m' | 'mm' | '%', AnswerKind> = { m: { type: 'metres', min: 0.05, max: 12 }, mm: { type: 'millimetres', min: 10, max: 5000 }, '%': { type: 'percent' } }
const UNIT: Record<string, 'm' | 'mm' | '%'> = { length: 'm', width: 'm', ceiling: 'm', reading: '%', 'wet-height': 'mm', 'wet-length': 'm' }
const RANGE: Record<string, [number, number]> = { length: [0.4, 25], width: [0.4, 25], ceiling: [1.8, 8], reading: [0, 100], 'wet-height': [10, 5000], 'wet-length': [0.05, 25] }

let numbers: Record<'m' | 'mm' | '%', Map<string, number>> | null = null
function numberTables() {
  if (numbers) return numbers
  const table = (k: 'm' | 'mm' | '%') => {
    const map = new Map<string, number>()
    for (const p of answerPhrases(NUMBER_KINDS[k])) if (!map.has(p.say)) map.set(p.say, p.value as number)
    return map
  }
  return (numbers = { m: table('m'), mm: table('mm'), '%': table('%') })
}

const NUMBER = '#'
const SURE_ROOM = -0.6
let tokens: Map<string, Token[]> | null = null
function tokenTable() {
  if (tokens) return tokens
  tokens = new Map()
  for (const { say, token } of TALK) {
    // The speech model often leaves the apostrophe out
    for (const s of new Set([say, say.replace(/'/g, '')])) tokens.set(s, [...(tokens.get(s) ?? []), token])
  }
  return tokens
}

/** Everything the phone listens for, whatever has been asked. */
export function talkPhrases(): Phrase[] {
  const nums = new Set(Object.values(numberTables()).flatMap(m => [...m.keys()]))
  return [...[...tokenTable().keys()].map(say => ({ say, value: say })), ...[...nums].map(say => ({ say, value: NUMBER + say }))]
}

/** A number for this item in its own unit, or null if it can't be one: "three point six" isn't a meter reading. */
export function numberFor(item: string, say: string): number | null {
  const unit = UNIT[item]
  if (!unit) return null
  const n = numberTables()[unit].get(say)
  const [min, max] = RANGE[item]
  return n !== undefined && n >= min && n <= max ? n : null
}

/** What a run of picked-out phrases means. `asked` is the item just asked about, which a bare number or answer belongs to. */
export function understand(found: { value: string | number; fit: number }[], asked: string | null = null): Heard[] {
  const out: Heard[] = []
  let open: string | null = null
  let loose: string | null = null
  let by = false
  const drop = () => {
    if (loose === null) return
    const n = asked ? numberFor(asked, loose) : null
    if (/percent$/.test(loose)) out.push({ type: 'answer', item: 'reading', value: numberFor('reading', loose) ?? 0 })
    else if (n !== null) out.push({ type: 'answer', item: asked!, value: n })
    // "One" and "two" turn up in any sentence
    else if (/ /.test(loose)) out.push({ type: 'number', say: loose })
    loose = null
  }
  for (const { value, fit } of found) {
    const f = String(value)
    if (f.startsWith(NUMBER)) {
      const say = f.slice(1)
      if (by && loose !== null) {
        const [a, b] = [numberFor('length', loose), numberFor('width', say)]
        if (a !== null && b !== null) out.push({ type: 'answer', item: 'length', value: a }, { type: 'answer', item: 'width', value: b })
        loose = null
        by = false
        open = null
        continue
      }
      by = false
      drop()
      const n = open ? numberFor(open, say) : null
      if (n !== null) out.push({ type: 'answer', item: open!, value: n })
      else loose = say
      open = null
      continue
    }
    const all = tokenTable().get(f)
    if (!all) continue
    const trailing = loose !== null ? all.find(t => t.type === 'label' && t.after) : undefined
    if (trailing?.type === 'label') {
      const n = numberFor(trailing.item, loose!)
      if (n !== null) { out.push({ type: 'answer', item: trailing.item, value: n }); loose = null; continue }
    }
    const token = all.find(t => t.type !== 'label' || !t.after)
    if (!token) continue
    // Changing room by mistake puts everything after it in the wrong place
    if (token.type === 'room' && fit < SURE_ROOM) continue
    if (token.type === 'by') { by = loose !== null; continue }
    drop()
    if (token.type === 'label') open = token.item
    else { open = null; out.push(token) }
  }
  drop()
  if (open) out.push({ type: 'measuring', item: open })
  return out
}

/** Typed words, read the same way as spoken ones: "left wall 3.6, skirting damaged". */
export function readTyped(text: string, asked: string | null = null): Heard[] {
  const spoken = text.toLowerCase().replace(/’/g, "'")
    .replace(/(\d+(?:[.]\d+)?)\s*(%|percent|mm|m\b|metres?|meters?)?/g, (_, n: string, unit?: string) => {
      const [whole, part] = n.split('.')
      const words = Number(whole) < 10000 ? sayWhole(Number(whole))[0] + (part ? ` point ${[...part].map(d => sayWhole(Number(d))[0]).join(' ')}` : '') : n
      return ` ${words}${!unit ? '' : /^(%|percent)/.test(unit) ? ' percent' : unit === 'mm' ? ' mil' : ' meters'} `
    })
    .replace(/[^a-z' ]+/g, ' ')
  const words = spoken.split(/\s+/).filter(Boolean)
  const table = tokenTable()
  const nums = Object.values(numberTables())
  const found: { value: string; fit: number }[] = []
  for (let i = 0; i < words.length;) {
    let took = 1
    for (let n = Math.min(9, words.length - i); n > 0; n--) {
      const say = words.slice(i, i + n).join(' ')
      const value = nums.some(m => m.has(say)) ? NUMBER + say : table.has(say) ? say : null
      if (value) { found.push({ value, fit: 0 }); took = n; break }
    }
    i += took
  }
  return understand(found, asked)
}
