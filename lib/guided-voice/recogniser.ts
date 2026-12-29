// The phone's own speech recognition: used inside a worker by the guided
// inspection and the voice test. Nothing leaves the phone.
import { CHUNK } from './audio'
import { MEL_BANDS, melFeatures, SAMPLE_RATE } from './features'
import { WordPieces } from './match'
import type { SpeechFiles } from './protocol'

type Tensor = { data: Float32Array; dims: number[] }
type Session = { run(feeds: Record<string, unknown>): Promise<Record<string, Tensor>> }
type Ort = {
  env: { wasm: { numThreads: number; wasmPaths: { mjs: string }; wasmBinary: ArrayBuffer } }
  Tensor: new (type: string, data: unknown, dims: number[]) => Tensor
  InferenceSession: { create(file: Uint8Array): Promise<Session> }
}

export class Recogniser {
  private state = new Float32Array(2 * 128)
  private context = new Float32Array(64)

  private constructor(private ort: Ort, private model: Session, private detector: Session, readonly words: WordPieces) {}

  static async load(files: SpeechFiles): Promise<Recogniser> {
    const runtime = URL.createObjectURL(files.runtime)
    const ort = (await import(/* turbopackIgnore: true */ /* webpackIgnore: true */ runtime)) as Ort
    ort.env.wasm.numThreads = 1
    ort.env.wasm.wasmPaths = { mjs: URL.createObjectURL(files.runtimeWasm) }
    ort.env.wasm.wasmBinary = files.wasm
    const detector = await ort.InferenceSession.create(new Uint8Array(files.detector))
    const model = await ort.InferenceSession.create(new Uint8Array(files.model))
    const r = new Recogniser(ort, model, detector, new WordPieces(files.pieces))
    // The first run is slow: get it over with
    await r.scores(new Float32Array(SAMPLE_RATE))
    return r
  }

  /** How likely each word piece is, for every 40 ms. */
  async scores(audio: Float32Array) {
    const { data, frames } = melFeatures(audio)
    const out = await this.model.run({
      audio_signal: new this.ort.Tensor('float32', data, [1, MEL_BANDS, frames]),
      length: new this.ort.Tensor('int64', BigInt64Array.from([BigInt(frames)]), [1]),
    })
    return { scores: out.logprobs.data, frames: out.logprobs.dims[1] }
  }

  /** Forgets what the voice detector heard before, such as the app itself talking. */
  reset() {
    this.state = new Float32Array(2 * 128)
    this.context = new Float32Array(64)
  }

  /** How likely it is that someone is talking in this piece of sound. */
  async voiceIn(chunk: Float32Array): Promise<number> {
    const input = new Float32Array(64 + CHUNK)
    input.set(this.context)
    input.set(chunk, 64)
    this.context = chunk.slice(-64)
    const out = await this.detector.run({
      input: new this.ort.Tensor('float32', input, [1, input.length]),
      state: new this.ort.Tensor('float32', this.state, [2, 1, 128]),
      sr: new this.ort.Tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), []),
    })
    this.state = Float32Array.from(out.stateN.data)
    return out.output.data[0]
  }
}
