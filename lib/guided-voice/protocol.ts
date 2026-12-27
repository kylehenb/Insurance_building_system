// Messages between the voice test page and its speech worker.
import type { Heard } from './match'

/** Files the test needs on the phone. Change the folder when any of them change. */
export const VOICE_FILES = '/voice-test/v2/'
export const DOWNLOADS = ['mic.js', 'speech-model.onnx', 'speech-start.onnx', 'word-pieces.txt', 'voice.bin', 'voice.json', 'ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']
export const DOWNLOAD_MB = 63

/** earlier: the question just answered, which can still be put right. */
export type ListenFor = { mode: 'answer' | 'correction'; question: string; earlier?: string } | { mode: 'photo'; earlier?: string } | { mode: 'describe' }

/** The speech files, handed over by the page: the offline store only answers
 * the page, not a worker whose script sits outside /voice-test. */
export type SpeechFiles = { runtime: Blob; runtimeWasm: Blob; wasm: ArrayBuffer; model: ArrayBuffer; detector: ArrayBuffer; pieces: string }

export type ToWorker =
  | { type: 'load'; files: SpeechFiles }
  | { type: 'listen'; id: number; listenFor: ListenFor }
  | { type: 'stop' }
  /** Stop a long description now, and keep what was said. */
  | { type: 'finish' }
  | { type: 'audio'; samples: Float32Array; rate: number }

export type FromWorker =
  | { type: 'ready' }
  | { type: 'speech'; id: number }
  | { type: 'heard'; id: number; heard: Heard; ms: number }
  | { type: 'described'; id: number; text: string; seconds: number }
  | { type: 'error'; message: string }
