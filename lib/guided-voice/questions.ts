// The offline voice test: one wet room from the water damage playbook
// (docs/guided-inspections-plan.md §3), asked the way a senior inspector would.
import type { AnswerKind, AnswerValue } from './answers'

type Option = { value: string; label: string; say: string[] }

const ROOMS: Option[] = [
  { value: 'bathroom', label: 'Bathroom', say: ['bathroom', 'main bathroom', 'the bathroom'] },
  { value: 'ensuite', label: 'Ensuite', say: ['ensuite', 'on suite', 'the ensuite'] },
  { value: 'toilet', label: 'Toilet', say: ['toilet', 'the toilet', 'powder room'] },
  { value: 'laundry', label: 'Laundry', say: ['laundry', 'the laundry'] },
  { value: 'kitchen', label: 'Kitchen', say: ['kitchen', 'the kitchen'] },
  { value: 'bedroom', label: 'Bedroom', say: ['bedroom', 'main bedroom', 'the bedroom', 'master bedroom'] },
  { value: 'robe', label: 'Walk-in robe', say: ['walk in robe', 'robe', 'wardrobe'] },
  { value: 'hallway', label: 'Hallway', say: ['hallway', 'passage', 'the hallway', 'the passage'] },
  { value: 'living', label: 'Living area', say: ['living room', 'lounge', 'lounge room', 'living area', 'dining room', 'family room'] },
  { value: 'study', label: 'Study', say: ['study', 'office', 'the study'] },
]
const YES_NO: Option[] = [
  { value: 'yes', label: 'Yes', say: ['yes', 'yeah', 'yep', 'yes it is', 'yes there is', 'yep there is'] },
  { value: 'no', label: 'No', say: ['no', 'nah', 'nope', 'no it is not', "no there isn't", 'none'] },
]
const NOT_SURE: Option = { value: 'unsure', label: 'Not sure', say: ['not sure', "don't know", "i don't know", "can't tell", 'unsure'] }

export type Question = {
  id: string
  /** Spoken aloud, and shown. */
  ask: string
  /** A few words, for fast mode. */
  short?: string
  /** A shorter second try. */
  again?: string
  onlyIfWet?: boolean
} & (
  | { step: 'answer'; kind: AnswerKind; screenOnly?: boolean }
  | { step: 'photo' }
  | { step: 'describe' }
)

export const QUESTIONS: Question[] = [
  { id: 'room', step: 'answer', short: 'Which room?', ask: 'Which room are you in?', kind: { type: 'choice', options: ROOMS } },
  { id: 'photo-door', step: 'photo', short: 'Photo from the doorway.', ask: 'Stand in the doorway and point the camera at the far corner. Say ready to take the photo.' },
  { id: 'length', step: 'answer', short: 'Left wall?', ask: 'Measure the wall on your left, corner to corner. How long is it?', again: 'How long is the wall on your left?', kind: { type: 'metres', min: 0.5, max: 12 } },
  { id: 'width', step: 'answer', short: 'Wall ahead?', ask: 'Now the wall straight ahead. How long is it?', kind: { type: 'metres', min: 0.5, max: 12 } },
  { id: 'door-offset', step: 'answer', short: 'Corner to doorway?', ask: 'How far is the doorway from the corner on your left?', kind: { type: 'metres', min: 0, max: 8 } },
  { id: 'ceiling', step: 'answer', short: 'Ceiling height?', ask: 'How high is the ceiling?', kind: { type: 'metres', min: 2, max: 5 } },
  { id: 'photo-back', step: 'photo', short: 'Photo back at the door.', ask: 'Go to the far corner and point the camera back at the door. Say ready to take the photo.' },
  { id: 'wet', step: 'answer', short: 'Any wet walls?', ask: 'Is any wall wet or damaged?', kind: {
    type: 'choice',
    options: [
      { ...YES_NO[0], say: [...YES_NO[0].say, 'yes one wall', 'one wall', 'yes two walls', 'two walls', 'yes a few walls'] },
      { ...YES_NO[1], say: [...YES_NO[1].say, 'all dry', "it's all dry", 'no damage'] },
    ],
  } },
  {
    id: 'which-wall', step: 'answer', short: 'Which wall is worst?', onlyIfWet: true,
    ask: 'Which wall is worst, as you look in from the door? Left, right, far wall or door wall?',
    again: 'Left, right, far wall or door wall?',
    kind: {
      type: 'choice',
      options: [
        { value: 'left', label: 'Left wall', say: ['left', 'left wall', 'the left wall', 'on the left'] },
        { value: 'right', label: 'Right wall', say: ['right', 'right wall', 'the right wall', 'on the right'] },
        { value: 'far', label: 'Far wall', say: ['far wall', 'the far wall', 'far', 'back wall', 'the back wall'] },
        { value: 'door', label: 'Door wall', say: ['door wall', 'the door wall', 'door'] },
      ],
    },
  },
  {
    id: 'other-side', step: 'answer', short: "What's behind it?", onlyIfWet: true, ask: 'What is on the other side of that wall?',
    kind: { type: 'choice', options: [...ROOMS, { value: 'outside', label: 'Outside', say: ['outside', "it's outside"] }, NOT_SURE] },
  },
  {
    id: 'wall-type', step: 'answer', short: 'Wall material?', onlyIfWet: true, ask: 'What is the wall? Plasterboard, plastered brick or tiles?',
    kind: {
      type: 'choice',
      options: [
        { value: 'plasterboard', label: 'Plasterboard', say: ['plasterboard', 'plaster board', 'gyprock', 'gyp rock', 'drywall'] },
        { value: 'brick', label: 'Plastered brick', say: ['plastered brick', 'brick', 'plaster on brick', 'double brick', 'rendered brick'] },
        { value: 'tiles', label: 'Tiles', say: ['tiles', 'tiled', 'tile'] },
        NOT_SURE,
      ],
    },
  },
  { id: 'wet-height', step: 'answer', short: 'Damage height?', onlyIfWet: true, ask: 'How high up the wall does the damage go, in millimetres?', kind: { type: 'millimetres', min: 10, max: 3000 } },
  { id: 'wet-length', step: 'answer', short: 'Damage length?', onlyIfWet: true, ask: 'How long is the damaged part, in metres?', kind: { type: 'metres', min: 0.1, max: 12 } },
  { id: 'meter', step: 'answer', short: 'Meter reading?', onlyIfWet: true, ask: 'What does the moisture meter read, as a percentage?', kind: { type: 'percent' } },
  { id: 'photo-damage', step: 'photo', short: 'Close photo, with your tape.', onlyIfWet: true, ask: 'Move in close, with your tape against the damage. Say ready to take the photo.' },
  {
    id: 'skirting', step: 'answer', short: 'Skirting?', ask: 'What is the skirting? Timber, MDF, tile or none?',
    kind: {
      type: 'choice',
      options: [
        { value: 'timber', label: 'Timber', say: ['timber', 'wood', 'pine', 'timber skirting', 'jarrah'] },
        { value: 'mdf', label: 'MDF', say: ['m d f', 'm d f skirting'] },
        { value: 'tile', label: 'Tile', say: ['tile', 'tiles', 'tiled'] },
        { value: 'none', label: 'None', say: ['none', 'no skirting', 'no skirtings', "there isn't any"] },
        NOT_SURE,
      ],
    },
  },
  {
    id: 'aware', step: 'answer', screenOnly: true, ask: 'Would the owner have been able to see this damage before now?',
    kind: { type: 'choice', options: [...YES_NO, NOT_SURE] },
  },
  { id: 'describe', step: 'describe', short: 'Tell me what happened.', ask: 'Last one. In your own words, tell me what you can see and what you think happened. Say nothing for a few seconds when you have finished.' },
]

/** The questions left to ask, given the answers so far. */
export function questionsFor(answers: Record<string, AnswerValue | undefined>): Question[] {
  return QUESTIONS.filter(q => !q.onlyIfWet || answers.wet !== 'no')
}

export const PHOTO_WORDS = ['ready', 'take it', 'take the photo', 'take photo', 'done'].map(say => ({ say, value: 'take' }))
