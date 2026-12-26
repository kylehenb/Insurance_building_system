// Microphone sound → 16 kHz, and where each answer starts and stops.
import { SAMPLE_RATE } from './features'

/** Changes the phone's sample rate (usually 48 kHz) to the model's, piece by piece. */
export class Resampler {
  private tail = new Float32Array(0)
  private pos = 0
  private readonly step: number
  private readonly half: number
  private readonly cutoff: number

  constructor(readonly rate: number) {
    this.step = rate / SAMPLE_RATE
    this.cutoff = Math.min(1, 1 / this.step) * 0.92
    this.half = Math.ceil(12 / this.cutoff)
    this.pos = this.half
    this.tail = new Float32Array(this.half)
  }

  push(input: Float32Array): Float32Array {
    if (this.rate === SAMPLE_RATE) return input
    const x = new Float32Array(this.tail.length + input.length)
    x.set(this.tail)
    x.set(input, this.tail.length)
    const out: number[] = []
    while (this.pos + this.half < x.length) {
      const centre = Math.floor(this.pos)
      let sum = 0
      for (let i = centre - this.half + 1; i <= centre + this.half; i++) {
        const d = i - this.pos
        const a = Math.PI * d * this.cutoff
        const sinc = Math.abs(a) < 1e-9 ? 1 : Math.sin(a) / a
        sum += x[i] * sinc * (0.5 + 0.5 * Math.cos((Math.PI * d) / (this.half + 1)))
      }
      out.push(sum * this.cutoff)
      this.pos += this.step
    }
    const drop = Math.max(0, Math.floor(this.pos) - this.half)
    this.tail = x.slice(drop)
    this.pos -= drop
    return Float32Array.from(out)
  }
}

export const CHUNK = 512 // 32 ms, what the speech detector takes
const chunksIn = (ms: number) => Math.round((ms / 1000) * SAMPLE_RATE / CHUNK)

export type SegmentEvent = { type: 'start' } | { type: 'end'; audio: Float32Array }

/** Cuts the sound into answers: starts a little before the voice, and waits
 * out the pause in "three… point six". */
export class Segmenter {
  private lead: Float32Array[] = []
  private taken: Float32Array[] = []
  private speaking = false
  private voiced = 0
  private quiet = 0
  private announced = false

  constructor(private pauseMs = 700, private maxMs = 12000) {}

  /** Someone is talking now. */
  get active() {
    return this.speaking
  }

  push(chunk: Float32Array, voice: number): SegmentEvent | null {
    if (!this.speaking) {
      this.lead.push(chunk)
      if (this.lead.length > chunksIn(400)) this.lead.shift()
      if (voice < 0.5) return null
      this.speaking = true
      this.taken = this.lead
      this.lead = []
      this.voiced = 1
      this.quiet = 0
      this.announced = false
      return null
    }
    this.taken.push(chunk)
    if (voice > 0.35) {
      this.voiced++
      this.quiet = 0
    } else this.quiet++
    if (!this.announced && this.voiced >= 3) {
      this.announced = true
      return { type: 'start' }
    }
    if (this.quiet < chunksIn(this.pauseMs) && this.taken.length < chunksIn(this.maxMs)) return null
    const audio = this.flush()
    return audio && { type: 'end', audio }
  }

  /** What's been said so far, or null for a click or a bump. */
  flush(): Float32Array | null {
    const audio = new Float32Array(this.taken.length * CHUNK)
    this.taken.forEach((c, i) => audio.set(c, i * CHUNK))
    const real = this.speaking && this.announced
    this.speaking = false
    this.lead = this.taken.slice(-chunksIn(200))
    this.taken = []
    return real ? audio : null
  }
}
