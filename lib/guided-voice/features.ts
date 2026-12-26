// Sound → the 80-band picture the speech model reads. Matches the settings the
// model was trained with (NeMo: 25 ms window, 10 ms step, 512-point FFT, slaney
// mel bands, each band levelled over the clip). Runs on the phone.

export const SAMPLE_RATE = 16000
export const MEL_BANDS = 80
const FFT = 512
const WINDOW = 400
const HOP = 160

const hzToMel = (f: number) => (f < 1000 ? f / (200 / 3) : 15 + Math.log(f / 1000) / (Math.log(6.4) / 27))
const melToHz = (m: number) => (m < 15 ? m * (200 / 3) : 1000 * Math.exp((m - 15) * (Math.log(6.4) / 27)))

let bank: { from: number; weights: Float64Array }[] | null = null
function melBank() {
  if (bank) return bank
  const top = hzToMel(SAMPLE_RATE / 2)
  const edges = Array.from({ length: MEL_BANDS + 2 }, (_, i) => melToHz((top * i) / (MEL_BANDS + 1)))
  bank = Array.from({ length: MEL_BANDS }, (_, b) => {
    const [lo, mid, hi] = [edges[b], edges[b + 1], edges[b + 2]]
    const from = Math.ceil((lo * FFT) / SAMPLE_RATE)
    const to = Math.floor((hi * FFT) / SAMPLE_RATE)
    const weights = new Float64Array(Math.max(0, to - from + 1))
    for (let k = from; k <= to; k++) {
      const f = (k * SAMPLE_RATE) / FFT
      weights[k - from] = (Math.max(0, Math.min((f - lo) / (mid - lo), (hi - f) / (hi - mid))) * 2) / (hi - lo)
    }
    return { from, weights }
  })
  return bank
}

const hann = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WINDOW - 1)))

function fft(re: Float64Array, im: Float64Array) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      ;[re[i], re[j]] = [re[j], re[i]]
      ;[im[i], im[j]] = [im[j], im[i]]
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const step = (-2 * Math.PI) / len
    for (let k = 0; k < len / 2; k++) {
      const c = Math.cos(step * k)
      const s = Math.sin(step * k)
      for (let i = k; i < n; i += len) {
        const j = i + len / 2
        const xr = re[j] * c - im[j] * s
        const xi = re[j] * s + im[j] * c
        re[j] = re[i] - xr
        im[j] = im[i] - xi
        re[i] += xr
        im[i] += xi
      }
    }
  }
}

/** Bands × frames, row by row, as the model takes it. */
export function melFeatures(audio: Float32Array): { data: Float32Array; frames: number } {
  const frames = Math.floor(audio.length / HOP) + 1
  const data = new Float32Array(MEL_BANDS * frames)
  const pre = new Float64Array(audio.length)
  for (let i = 0; i < audio.length; i++) pre[i] = audio[i] - (i ? 0.97 * audio[i - 1] : 0)
  const mel = melBank()
  const re = new Float64Array(FFT)
  const im = new Float64Array(FFT)
  for (let t = 0; t < frames; t++) {
    re.fill(0)
    im.fill(0)
    const start = t * HOP - WINDOW / 2
    for (let i = 0; i < WINDOW; i++) re[i] = (pre[start + i] ?? 0) * hann[i]
    fft(re, im)
    for (let b = 0; b < MEL_BANDS; b++) {
      const { from, weights } = mel[b]
      let sum = 0
      for (let k = 0; k < weights.length; k++) sum += weights[k] * (re[from + k] ** 2 + im[from + k] ** 2)
      data[b * frames + t] = Math.log(sum + 2 ** -24)
    }
  }
  for (let b = 0; b < MEL_BANDS; b++) {
    const row = data.subarray(b * frames, (b + 1) * frames)
    let mean = 0
    for (const v of row) mean += v / frames
    let variance = 0
    for (const v of row) variance += (v - mean) ** 2
    const sd = Math.sqrt(variance / Math.max(1, frames - 1)) + 1e-5
    for (let t = 0; t < frames; t++) row[t] = (row[t] - mean) / sd
  }
  return { data, frames }
}
