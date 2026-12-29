// The phone's own speech recognition, off the main thread so the camera stays
// smooth. Nothing leaves the phone.
import { answerPhrases, commandPhrases, correctionPhrases, earlierPhrases, type Phrase } from '@/lib/guided-voice/answers'
import { CHUNK, Resampler, Segmenter } from '@/lib/guided-voice/audio'
import { SAMPLE_RATE } from '@/lib/guided-voice/features'
import { matchPhrases, type Grammar, type Heard } from '@/lib/guided-voice/match'
import type { FromWorker, ListenFor, ToWorker } from '@/lib/guided-voice/protocol'
import { PHOTO_WORDS, QUESTIONS } from '@/lib/guided-voice/questions'
import { Recogniser } from '@/lib/guided-voice/recogniser'

const post = (m: FromWorker) => self.postMessage(m)

let speech: Recogniser
const grammars = new Map<string, Grammar>()

function grammarFor(what: ListenFor): Grammar | null {
  if (what.mode === 'describe') return null
  const key = `${what.mode}:${what.mode === 'photo' ? '' : what.question}:${what.earlier ?? ''}`
  let g = grammars.get(key)
  if (g) return g
  const last = QUESTIONS.find(x => x.id === what.earlier)
  const fixes = last?.step === 'answer' ? earlierPhrases(last.kind) : []
  if (what.mode === 'photo') g = speech.words.grammar([...PHOTO_WORDS, ...commandPhrases(), ...fixes])
  else {
    const q = QUESTIONS.find(x => x.id === what.question)
    if (q?.step !== 'answer') return null
    g = speech.words.grammar(what.mode === 'correction' ? correctionPhrases(q.kind) : withFixes([...answerPhrases(q.kind), ...commandPhrases()], fixes))
  }
  grammars.set(key, g)
  return g
}

/** "No damage" can answer this question: then it isn't about the last one. */
function withFixes(phrases: Phrase[], fixes: Phrase[]): Phrase[] {
  const taken = new Set(phrases.map(p => p.say))
  return [...phrases, ...fixes.filter(p => !taken.has(p.say))]
}

async function recognise(audio: Float32Array, grammar: Grammar): Promise<{ heard: Heard; ms: number }> {
  const started = performance.now()
  const { scores, frames } = await speech.scores(audio)
  return { heard: matchPhrases(scores, frames, speech.words, grammar), ms: Math.round(performance.now() - started) }
}

const NOTHING: Grammar = { arcFrom: new Int32Array(0), arcTo: new Int32Array(0), arcPiece: new Int32Array(0), nodes: 1, ends: [] }

let resampler: Resampler | null = null
let waiting = new Float32Array(0)
let listening: { id: number; what: ListenFor; grammar: Grammar | null; segments: Segmenter; text: string[]; spoke: boolean; quiet: number; samples: number; held: Held | null } | null = null
/** Half-heard ("three point…"): wait a moment, as the rest may be coming. */
type Held = { audio: Float32Array; heard: Heard; ms: number; until: number }
const WAIT_FOR_REST_S = 1

function startListening(id: number, what: ListenFor) {
  waiting = new Float32Array(0)
  speech.reset()
  listening = { id, what, grammar: grammarFor(what), segments: new Segmenter(), text: [], spoke: false, quiet: 0, samples: 0, held: null }
}

const DESCRIBE_QUIET_S = 4
const DESCRIBE_MAX_S = 90

async function takeAudio(samples: Float32Array, rate: number) {
  if (!listening) return
  if (resampler?.rate !== rate) resampler = new Resampler(rate)
  const more = resampler.push(samples)
  const joined = new Float32Array(waiting.length + more.length)
  joined.set(waiting)
  joined.set(more, waiting.length)
  let at = 0
  for (; at + CHUNK <= joined.length && listening; at += CHUNK) {
    const chunk = joined.slice(at, at + CHUNK)
    const now = listening
    now.samples += CHUNK
    const voice = await speech.voiceIn(chunk)
    now.quiet = voice > 0.35 ? 0 : now.quiet + CHUNK / SAMPLE_RATE
    const event = now.segments.push(chunk, voice)
    if (event?.type === 'start') {
      now.spoke = true
      post({ type: 'speech', id: now.id })
    }
    if (event?.type === 'end') {
      if (now.what.mode === 'describe') {
        const { heard } = await recognise(event.audio, NOTHING)
        if (heard.raw) now.text.push(heard.raw)
      } else {
        const grammar = now.grammar ?? NOTHING
        const before = now.held
        let audio = event.audio
        if (before) {
          audio = new Float32Array(before.audio.length + event.audio.length)
          audio.set(before.audio)
          audio.set(event.audio, before.audio.length)
        }
        let { heard, ms } = await recognise(audio, grammar)
        // The first part may have been said to someone else
        if (before && heard.result !== 'clear') {
          const alone = await recognise(event.audio, grammar)
          ms += alone.ms
          if (alone.heard.result === 'clear') heard = alone.heard
        }
        if (heard.result !== 'clear' && !before) now.held = { audio, heard, ms, until: now.samples + WAIT_FOR_REST_S * SAMPLE_RATE }
        else {
          listening = null
          post({ type: 'heard', id: now.id, heard, ms })
        }
      }
    } else if (now.held && now.samples > now.held.until && !now.segments.active) {
      listening = null
      post({ type: 'heard', id: now.id, heard: now.held.heard, ms: now.held.ms })
    }
    const seconds = now.samples / SAMPLE_RATE
    if (now.what.mode === 'describe' && ((now.spoke && now.quiet > DESCRIBE_QUIET_S) || seconds > DESCRIBE_MAX_S)) {
      listening = null
      post({ type: 'described', id: now.id, text: now.text.join('. '), seconds: Math.round(seconds) })
    }
  }
  waiting = joined.slice(at)
}

async function finish() {
  const now = listening
  listening = null
  if (now?.what.mode !== 'describe') return
  const rest = now.segments.flush()
  if (rest) {
    const { heard } = await recognise(rest, NOTHING)
    if (heard.raw) now.text.push(heard.raw)
  }
  post({ type: 'described', id: now.id, text: now.text.join('. '), seconds: Math.round(now.samples / SAMPLE_RATE) })
}

// One at a time, in order
let queue: Promise<void> = Promise.resolve()
self.onmessage = (e: MessageEvent<ToWorker>) => {
  const m = e.data
  queue = queue
    .then(async () => {
      if (m.type === 'load') {
        speech = await Recogniser.load(m.files)
        post({ type: 'ready' })
      } else if (m.type === 'listen') startListening(m.id, m.listenFor)
      else if (m.type === 'stop') listening = null
      else if (m.type === 'finish') await finish()
      else await takeAudio(m.samples, m.rate)
    })
    .catch((err: unknown) => post({ type: 'error', message: err instanceof Error ? err.message : String(err) }))
}
