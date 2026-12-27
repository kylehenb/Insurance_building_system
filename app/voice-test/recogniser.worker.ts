// The phone's own speech recognition, off the main thread so the camera stays
// smooth. Nothing leaves the phone.
import { answerPhrases, commandPhrases, correctionPhrases, earlierPhrases, type Phrase } from '@/lib/guided-voice/answers'
import { CHUNK, Resampler, Segmenter } from '@/lib/guided-voice/audio'
import { MEL_BANDS, melFeatures, SAMPLE_RATE } from '@/lib/guided-voice/features'
import { matchPhrases, WordPieces, type Grammar, type Heard } from '@/lib/guided-voice/match'
import type { FromWorker, ListenFor, SpeechFiles, ToWorker } from '@/lib/guided-voice/protocol'
import { PHOTO_WORDS, QUESTIONS } from '@/lib/guided-voice/questions'

type Tensor = { data: Float32Array; dims: number[] }
type Session = { run(feeds: Record<string, unknown>): Promise<Record<string, Tensor>> }
type Ort = {
  env: { wasm: { numThreads: number; wasmPaths: { mjs: string }; wasmBinary: ArrayBuffer } }
  Tensor: new (type: string, data: unknown, dims: number[]) => Tensor
  InferenceSession: { create(file: Uint8Array): Promise<Session> }
}

const post = (m: FromWorker) => self.postMessage(m)

let ort: Ort
let model: Session
let detector: Session
let words: WordPieces
const grammars = new Map<string, Grammar>()

async function load(files: SpeechFiles) {
  const runtime = URL.createObjectURL(files.runtime)
  ort = (await import(/* turbopackIgnore: true */ /* webpackIgnore: true */ runtime)) as Ort
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmPaths = { mjs: URL.createObjectURL(files.runtimeWasm) }
  ort.env.wasm.wasmBinary = files.wasm
  words = new WordPieces(files.pieces)
  detector = await ort.InferenceSession.create(new Uint8Array(files.detector))
  model = await ort.InferenceSession.create(new Uint8Array(files.model))
  // The first run is slow: get it over with
  await soundScores(new Float32Array(SAMPLE_RATE))
}

function grammarFor(what: ListenFor): Grammar | null {
  if (what.mode === 'describe') return null
  const key = `${what.mode}:${what.mode === 'photo' ? '' : what.question}:${what.earlier ?? ''}`
  let g = grammars.get(key)
  if (g) return g
  const last = QUESTIONS.find(x => x.id === what.earlier)
  const fixes = last?.step === 'answer' ? earlierPhrases(last.kind) : []
  if (what.mode === 'photo') g = words.grammar([...PHOTO_WORDS, ...commandPhrases(), ...fixes])
  else {
    const q = QUESTIONS.find(x => x.id === what.question)
    if (q?.step !== 'answer') return null
    g = words.grammar(what.mode === 'correction' ? correctionPhrases(q.kind) : withFixes([...answerPhrases(q.kind), ...commandPhrases()], fixes))
  }
  grammars.set(key, g)
  return g
}

/** "No damage" can answer this question: then it isn't about the last one. */
function withFixes(phrases: Phrase[], fixes: Phrase[]): Phrase[] {
  const taken = new Set(phrases.map(p => p.say))
  return [...phrases, ...fixes.filter(p => !taken.has(p.say))]
}

async function soundScores(audio: Float32Array) {
  const { data, frames } = melFeatures(audio)
  const out = await model.run({
    audio_signal: new ort.Tensor('float32', data, [1, MEL_BANDS, frames]),
    length: new ort.Tensor('int64', BigInt64Array.from([BigInt(frames)]), [1]),
  })
  return { scores: out.logprobs.data, frames: out.logprobs.dims[1] }
}

async function recognise(audio: Float32Array, grammar: Grammar): Promise<{ heard: Heard; ms: number }> {
  const started = performance.now()
  const { scores, frames } = await soundScores(audio)
  return { heard: matchPhrases(scores, frames, words, grammar), ms: Math.round(performance.now() - started) }
}

const NOTHING: Grammar = { arcFrom: new Int32Array(0), arcTo: new Int32Array(0), arcPiece: new Int32Array(0), nodes: 1, ends: [] }

let resampler: Resampler | null = null
let waiting = new Float32Array(0)
let state = new Float32Array(2 * 128)
let context = new Float32Array(64)
let listening: { id: number; what: ListenFor; grammar: Grammar | null; segments: Segmenter; text: string[]; spoke: boolean; quiet: number; samples: number; held: Held | null } | null = null
/** Half-heard ("three point…"): wait a moment, as the rest may be coming. */
type Held = { audio: Float32Array; heard: Heard; ms: number; until: number }
const WAIT_FOR_REST_S = 1

function startListening(id: number, what: ListenFor) {
  waiting = new Float32Array(0)
  state = new Float32Array(2 * 128)
  context = new Float32Array(64)
  listening = { id, what, grammar: grammarFor(what), segments: new Segmenter(), text: [], spoke: false, quiet: 0, samples: 0, held: null }
}

async function voiceIn(chunk: Float32Array): Promise<number> {
  const input = new Float32Array(64 + CHUNK)
  input.set(context)
  input.set(chunk, 64)
  context = chunk.slice(-64)
  const out = await detector.run({
    input: new ort.Tensor('float32', input, [1, input.length]),
    state: new ort.Tensor('float32', state, [2, 1, 128]),
    sr: new ort.Tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), []),
  })
  state = Float32Array.from(out.stateN.data)
  return out.output.data[0]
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
    const voice = await voiceIn(chunk)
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
        await load(m.files)
        post({ type: 'ready' })
      } else if (m.type === 'listen') startListening(m.id, m.listenFor)
      else if (m.type === 'stop') listening = null
      else if (m.type === 'finish') await finish()
      else await takeAudio(m.samples, m.rate)
    })
    .catch((err: unknown) => post({ type: 'error', message: err instanceof Error ? err.message : String(err) }))
}
