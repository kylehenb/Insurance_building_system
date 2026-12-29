// Listens for the whole call, off the main thread so the camera stays smooth,
// and picks out what matters from whatever is said. Nothing leaves the phone.
import { talkPhrases } from '@/lib/guided-inspection/talk'
import { CHUNK, Resampler, Segmenter } from '@/lib/guided-voice/audio'
import type { Grammar } from '@/lib/guided-voice/match'
import type { SpeechFiles } from '@/lib/guided-voice/protocol'
import { Recogniser } from '@/lib/guided-voice/recogniser'
import { spotPhrases, type Spotted } from '@/lib/guided-voice/spot'

export type ToListener =
  | { type: 'load'; files: SpeechFiles }
  | { type: 'audio'; samples: Float32Array; rate: number }
  /** The app is about to talk, or the microphone is off: forget what's half heard. */
  | { type: 'clear' }
export type FromListener =
  | { type: 'ready' }
  | { type: 'speech' }
  /** Always follows 'speech', even when nothing was picked out. */
  | { type: 'heard'; found: Spotted[]; raw: string }
  | { type: 'error'; message: string }

const post = (m: FromListener) => self.postMessage(m)

let speech: Recogniser
let grammar: Grammar
let resampler: Resampler | null = null
let waiting = new Float32Array(0)
const newSegments = () => new Segmenter(650, 14000)
let segments = newSegments()
let started = false

async function take(samples: Float32Array, rate: number) {
  if (resampler?.rate !== rate) resampler = new Resampler(rate)
  const more = resampler.push(samples)
  const joined = new Float32Array(waiting.length + more.length)
  joined.set(waiting)
  joined.set(more, waiting.length)
  let at = 0
  for (; at + CHUNK <= joined.length; at += CHUNK) {
    const chunk = joined.slice(at, at + CHUNK)
    const event = segments.push(chunk, await speech.voiceIn(chunk))
    if (event?.type === 'start') { started = true; post({ type: 'speech' }) }
    if (event?.type === 'end') {
      const { scores, frames } = await speech.scores(event.audio)
      started = false
      post({ type: 'heard', ...spotPhrases(scores, frames, speech.words, grammar) })
    }
  }
  waiting = joined.slice(at)
}

// One at a time, in order
let queue: Promise<void> = Promise.resolve()
self.onmessage = (e: MessageEvent<ToListener>) => {
  const m = e.data
  queue = queue
    .then(async () => {
      if (m.type === 'load') {
        speech = await Recogniser.load(m.files)
        grammar = speech.words.grammar(talkPhrases())
        post({ type: 'ready' })
      } else if (m.type === 'clear') {
        segments = newSegments()
        waiting = new Float32Array(0)
        speech.reset()
        if (started) { started = false; post({ type: 'heard', found: [], raw: '' }) }
      } else await take(m.samples, m.rate)
    })
    .catch((err: unknown) => post({ type: 'error', message: err instanceof Error ? err.message : String(err) }))
}
