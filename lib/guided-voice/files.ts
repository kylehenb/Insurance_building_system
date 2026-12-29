// The speech files, fetched by the page (from the phone's kept copy when
// there's no signal) and handed to a worker.
import { VOICE_FILES, type SpeechFiles } from './protocol'

export async function speechFiles(): Promise<SpeechFiles> {
  const get = async (f: string) => {
    const r = await fetch(VOICE_FILES + f)
    if (!r.ok) throw new Error('Part of the download is missing. Download it again.')
    return r
  }
  // Run from memory, a script has no address of its own: give it the real one
  const script = async (f: string) => {
    const text = await (await get(f)).text()
    return new Blob([text.replaceAll('import.meta.url', JSON.stringify(new URL(VOICE_FILES + f, location.origin).href))], { type: 'text/javascript' })
  }
  const bytes = async (f: string) => (await get(f)).arrayBuffer()
  const [runtime, runtimeWasm, wasm, model, detector, pieces] = await Promise.all([
    script('ort.wasm.min.mjs'), script('ort-wasm-simd-threaded.mjs'), bytes('ort-wasm-simd-threaded.wasm'),
    bytes('speech-model.onnx'), bytes('speech-start.onnx'), get('word-pieces.txt').then(r => r.text()),
  ])
  return { runtime, runtimeWasm, wasm, model, detector, pieces }
}

/** Loads a speech worker. Resolves once it can listen. */
export function loadWorker(worker: Worker, files: SpeechFiles): Promise<Worker> {
  return new Promise((resolve, reject) => {
    const fail = (why: string) => { worker.terminate(); reject(new Error(why)) }
    worker.onmessage = (e: MessageEvent<{ type: string; message?: string }>) => {
      if (e.data.type === 'ready') resolve(worker)
      else if (e.data.type === 'error') fail(e.data.message ?? 'The speech part would not start.')
    }
    worker.onerror = () => fail('The speech part would not start on this phone.')
    worker.postMessage({ type: 'load', files }, [files.wasm, files.model, files.detector])
  })
}

/** Recorded lines: one file of sound, and where each line sits in it. */
export type Voice = { index: Record<string, [number, number]>; data: ArrayBuffer }
export async function loadVoice(folder: string): Promise<Voice> {
  const [index, data] = await Promise.all([
    fetch(`${folder}voice.json`).then(r => r.json() as Promise<Voice['index']>),
    fetch(`${folder}voice.bin`).then(r => r.arrayBuffer()),
  ])
  return { index, data }
}
