// One call: the camera, the microphone, the voice, and the guide on the other
// end (lib/guided-inspection/guide.ts). CallScreen.tsx only draws its state.
import { answer, itemsFor, roomById, unanswer, valueOf, type Inspection } from '@/lib/guided-inspection/checklist'
import { happened, newGuide, type Guide, type Happened, type Stage } from '@/lib/guided-inspection/guide'
import { EXTRA_PHOTO, showValue, type Item, type Option, type Room, type Value } from '@/lib/guided-inspection/items'
import { readTyped, understand, type Heard } from '@/lib/guided-inspection/talk'
import { Camera, PICTURE, type Lens } from '@/lib/guided-voice/camera'
import { loadWorker, speechFiles, type Voice } from '@/lib/guided-voice/files'
import type { FromListener, ToListener } from './listener.worker'

/** The recorded lines. Change the folder when they change. */
export const GUIDED_FILES = '/guided/v1/'

export type Noted = { key: number; text: string; room: string; item: string; fixable: boolean }
export type View = {
  phase: 'connecting' | 'live' | 'held'
  /** What it's saying, or last said. */
  caption: string
  speaking: boolean
  hearing: boolean
  muted: boolean
  /** Its voice is off: the words still show. */
  silent: boolean
  camera: boolean
  lens: Lens | null
  room: string | null
  /** Just filled in. They fade by themselves. */
  noted: Noted[]
  /** Quick taps for what it just asked, when talking doesn't suit. */
  taps: Option[]
  taking: boolean
  problem: string | null
  over: boolean
}
export type Place = { stage: Stage; room: string | null }
type Keep = (now: () => { inspection: Inspection; place: Place }, photo?: { file: File; room: string; item: string }) => Promise<boolean>

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
export const startListener = async () =>
  loadWorker(new Worker(new URL('./listener.worker.ts', import.meta.url), { type: 'module' }), await speechFiles())

export class Call {
  view: View = { phase: 'connecting', caption: '', speaking: false, hearing: false, muted: false, silent: false, camera: false, lens: null, room: null, noted: [], taps: [], taking: false, problem: null, over: false }
  readonly camera = new Camera(lens => this.show({ lens }))
  /** The glow follows whoever is talking. */
  level: ((who: 'you' | 'guide', loud: number) => void) | null = null
  private guide: Guide
  private stream: MediaStream | null = null
  private mic: AudioWorkletNode | null = null
  private out: AnalyserNode
  private timer: ReturnType<typeof setInterval> | null = null
  /** Goes up whenever it starts, stops or says something new, so nothing old carries on. */
  private turn = 0
  private playing: AudioBufferSourceNode[] = []
  private keys = 0
  /** Something is open over the call: don't prompt. */
  private busy = false

  constructor(private worker: Worker, private audio: AudioContext, private voice: Voice, inspection: Inspection, private from: Place | undefined, private changed: (v: View) => void, private keep: Keep) {
    this.guide = newGuide(inspection, Date.now(), from)
    this.out = audio.createAnalyser()
    this.out.fftSize = 512
    this.out.connect(audio.destination)
    worker.onmessage = (e: MessageEvent<FromListener>) => this.fromWorker(e.data)
  }

  private show(part: Partial<View>) {
    this.view = { ...this.view, ...part }
    this.changed(this.view)
  }
  private toWorker(m: ToListener, move: Transferable[] = []) { this.worker.postMessage(m, move) }

  private fromWorker(m: FromListener) {
    if (this.view.phase !== 'live') return
    if (m.type === 'speech') this.show({ hearing: true })
    else if (m.type === 'heard') {
      this.show({ hearing: false })
      if (m.raw) this.happened({ type: 'heard', heard: understand(m.found, this.guide.asked), raw: m.raw })
    } else if (m.type === 'error') this.show({ hearing: false, problem: 'It stopped hearing you. End the call and start it again. Everything so far is saved.' })
  }

  /** Starts the call, or picks it up again after it was held. */
  async start() {
    const turn = ++this.turn
    this.show({ phase: 'connecting', problem: null })
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession
    if (session) session.type = 'play-and-record'
    const sound = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    const devices = navigator.mediaDevices
    let problem: string | null = null
    let stream = await devices.getUserMedia({ audio: sound, video: { facingMode: 'environment', ...PICTURE } }).catch(() => null)
    if (!stream) {
      stream = await devices.getUserMedia({ audio: sound }).catch(() => null)
      problem = stream ? 'The camera is blocked. Allow it for this site in the phone’s settings.' : 'The camera and microphone are blocked. Allow them for this site in the phone’s settings, or type instead.'
    }
    if (turn !== this.turn) { stream?.getTracks().forEach(t => t.stop()); return }
    this.stream = stream
    await this.audio.resume()
    if (stream) {
      this.mic = new AudioWorkletNode(this.audio, 'mic', { numberOfOutputs: 0 })
      this.mic.port.onmessage = (e: MessageEvent<Float32Array>) => this.fromMic(e.data)
      this.audio.createMediaStreamSource(stream).connect(this.mic)
    }
    const track = stream?.getVideoTracks()[0]
    this.show({ phase: 'live', problem, camera: !!track })
    this.toWorker({ type: 'clear' })
    this.happened({ type: 'start' })
    this.timer = setInterval(() => { if (!this.busy && !this.view.speaking && !this.view.hearing && !this.view.taking) this.happened({ type: 'tick' }) }, 500)
    if (track) await this.camera.use(track)
  }

  private fromMic(samples: Float32Array) {
    if (this.busy || this.view.muted || this.view.speaking || this.view.phase !== 'live') return
    let sum = 0
    for (let i = 0; i < samples.length; i += 4) sum += samples[i] * samples[i]
    this.level?.('you', Math.min(1, Math.sqrt((sum * 4) / samples.length) * 9))
    this.toWorker({ type: 'audio', samples, rate: this.audio.sampleRate }, [samples.buffer])
  }

  private happened(event: Happened) {
    const did = happened(this.guide, event, Date.now(), newId)
    const moved = did.guide.inspection !== this.guide.inspection || did.guide.room !== this.guide.room || did.guide.stage !== this.guide.stage
    const was = this.guide.room
    this.guide = did.guide
    const g = this.guide
    const part: Partial<View> = { room: (g.room && roomById(g.inspection, g.room)?.name) || null, taps: this.taps(), over: g.stage === 'over' }
    if (did.noted.length) part.noted = [...this.view.noted.filter(n => !did.noted.some(d => d.room === n.room && d.item === n.item)), ...did.noted.filter((d, k) => !did.noted.slice(k + 1).some(x => x.room === d.room && x.item === d.item)).map(n => ({ key: ++this.keys, ...n, text: this.describe(n.room, n.item), fixable: this.lookUp(n.room, n.item)?.item.kind === 'answer' }))].slice(-4)
    this.show(part)
    if (g.room !== was) {
      this.click()
      // The last room's words don't belong in this one
      if (!did.say.length) this.show({ caption: '' })
    }
    if (did.noted.length) {
      if (g.room === was) this.click()
      const keys = part.noted!.map(n => n.key)
      setTimeout(() => this.show({ noted: this.view.noted.filter(n => !keys.includes(n.key)) }), 6000)
    }
    if (did.say.length) void this.say(did.say)
    if (did.snap) void this.snap()
    if (moved && event.type !== 'photo') void this.save()
    return did
  }
  private now = () => ({ inspection: this.guide.inspection, place: this.place() })
  private place = (): Place => ({ stage: this.guide.stage, room: this.guide.room })
  private async save() {
    const ok = await this.keep(this.now)
    if (!ok) this.show({ problem: 'The phone isn’t saving. Free up some space, and keep this open.' })
    else if (this.view.problem?.startsWith('The phone isn’t')) this.show({ problem: null })
  }

  private describe(roomId: string, itemId: string): string {
    const room = roomById(this.guide.inspection, roomId)
    const item = itemId === 'extra' ? EXTRA_PHOTO : this.lookUp(roomId, itemId)?.item
    if (itemId === 'plumbing') return 'Plumber’s work'
    if (!room || !item) return itemId === 'notes' ? 'Noted' : itemId
    if (item.kind === 'photo') return item.short
    if (itemId === 'condition') return room.condition === 'dry' ? 'Dry' : 'Wet or damaged'
    const v = valueOf(room, item)
    // Free talk is written down roughly: no use showing it
    return v === undefined || item.input.type === 'text' ? `${item.short}: noted` : `${item.short.replace(/\?$/, '')}: ${showValue(item, v)}`
  }

  private taps(): Option[] {
    const g = this.guide
    const yesNo = [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }]
    if ((g.stage === 'safe' && g.asked) || g.stage === 'elsewhere') return yesNo
    const room = g.room ? roomById(g.inspection, g.room) : undefined
    const item = room && itemsFor(room).find(i => i.id === g.asked)
    if (item?.kind !== 'answer') return []
    if (item.input.type === 'choice') return item.input.options
    return item.input.type === 'many' ? [...item.input.options, { value: 'no', label: item.input.none }] : []
  }

  tapped(value: string) {
    const asked = this.guide.asked
    const yesNo = value === 'yes' || value === 'no'
    const heard: Heard[] = this.guide.stage !== 'tour' || (yesNo && asked !== 'floor-damaged' && asked !== 'skirting-damaged')
      ? [{ type: 'command', name: value === 'yes' ? 'yes' : 'no' }]
      : asked === 'else' ? [{ type: 'also', value }] : asked === 'surface' ? [{ type: 'surface', value }] : asked ? [{ type: 'answer', item: asked, value }] : []
    this.happened({ type: 'heard', heard, raw: value })
  }
  typed(text: string) { this.happened({ type: 'heard', heard: readTyped(text, this.guide.asked), raw: text }) }

  attach(video: HTMLVideoElement | null) { this.camera.video = video }
  onLevel(f: Call['level']) { this.level = f }
  lookUp(roomId: string, itemId: string): { room: Room; item: Item } | null {
    const room = roomById(this.guide.inspection, roomId)
    // Said about a dry room, it's still kept, and still shown
    const item = room && [...itemsFor(room), ...itemsFor({ ...room, condition: 'affected' })].find(i => i.id === itemId)
    return item ? { room, item } : null
  }
  rooms = () => this.guide.inspection.rooms
  /** While they put something right by hand. */
  pauseFor(busy: boolean) { this.busy = busy; this.guide = { ...this.guide, at: Date.now() }; this.toWorker({ type: 'clear' }) }
  goTo(name: string) { this.happened({ type: 'heard', heard: [{ type: 'room', name }], raw: name }) }
  /** Something noted wrongly: changed by hand, or taken out. */
  put(room: string, item: string, value: Value | null) {
    const i = this.guide.inspection
    this.guide = { ...this.guide, inspection: value === null ? unanswer(i, room, item) : answer(i, room, item, value) }
    this.show({ noted: this.view.noted.filter(n => n.room !== room || n.item !== item) })
    void this.save()
  }

  async snap() {
    if (this.view.taking || this.view.phase !== 'live') return
    const canvas = this.camera.grab()
    if (!canvas) return
    this.show({ taking: true })
    this.click(true)
    const closeUp = this.view.lens === 'normal'
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.95))
    canvas.width = canvas.height = 0
    const before = this.guide
    let saved = false
    if (blob) {
      const did = this.happened({ type: 'photo', closeUp })
      if (did.photo) saved = await this.keep(this.now, { file: new File([blob], 'photo.jpg', { type: 'image/jpeg' }), ...did.photo })
      // Not ticked off if it wasn't kept
      if (!saved && did.photo) {
        const { room, item } = did.photo
        const had = roomById(before.inspection, room)?.photos.includes(item)
        const drop = <R extends { id: string; photos: string[] }>(r: R): R => (r.id === room && !had ? { ...r, photos: r.photos.filter(p => p !== item) } : r)
        this.guide = { ...this.guide, inspection: { ...this.guide.inspection, job: drop(this.guide.inspection.job), rooms: this.guide.inspection.rooms.map(drop) } }
      }
    }
    this.show({ taking: false, ...(saved ? {} : { problem: 'That photo wasn’t saved. Free up some space on the phone, then take it again.' }) })
  }

  /** A soft click: got it. Lower for a photo. */
  private click(shutter = false) {
    if (this.view.silent && !shutter) return
    const at = this.audio.currentTime
    const tone = this.audio.createOscillator()
    const gain = this.audio.createGain()
    tone.frequency.value = shutter ? 520 : 1180
    gain.gain.setValueAtTime(0.0001, at)
    gain.gain.exponentialRampToValueAtTime(0.12, at + 0.008)
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.09)
    tone.connect(gain).connect(this.audio.destination)
    tone.start(at)
    tone.stop(at + 0.1)
  }

  private hush() {
    for (const p of this.playing) { p.onended = null; try { p.stop() } catch { /* already over */ } }
    this.playing = []
  }

  private async say(lines: string[]) {
    const turn = ++this.turn
    this.hush()
    this.show({ caption: lines.join(' ') })
    if (this.view.silent) { this.show({ speaking: false }); return }
    this.toWorker({ type: 'clear' })
    this.show({ speaking: true, hearing: false })
    const sounds = await Promise.all(lines.map(l => this.voice.index[l]).filter(Boolean).map(([at, size]) => this.audio.decodeAudioData(this.voice.data.slice(at, at + size)))).catch(() => [])
    if (turn !== this.turn) return
    let at = this.audio.currentTime + 0.05
    for (const buffer of sounds) {
      const source = this.audio.createBufferSource()
      source.buffer = buffer
      source.connect(this.out)
      source.start(at)
      at += buffer.duration + 0.04
      this.playing.push(source)
    }
    const wave = new Uint8Array(this.out.fftSize)
    const until = performance.now() + (at - this.audio.currentTime) * 1000 + 120
    while (performance.now() < until) {
      this.out.getByteTimeDomainData(wave)
      this.level?.('guide', Math.min(1, Math.max(...wave.map(w => Math.abs(w - 128))) / 70))
      await new Promise(r => setTimeout(r, 60))
      if (turn !== this.turn) return
    }
    this.level?.('guide', 0)
    this.playing = []
    // Its own talking isn't quiet time
    this.guide = { ...this.guide, at: Date.now() }
    this.show({ speaking: false })
  }
  /** A tap on the words: stop talking and listen. */
  interrupt() {
    if (!this.view.speaking) return
    this.turn++
    this.hush()
    this.guide = { ...this.guide, at: Date.now() }
    this.show({ speaking: false })
  }

  mute(muted: boolean) { this.toWorker({ type: 'clear' }); this.show({ muted, hearing: false }) }
  silence(silent: boolean) { if (silent) this.interrupt(); this.show({ silent }) }

  private hangUp() {
    this.turn++
    this.hush()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.camera.close()
    this.stream?.getTracks().forEach(t => t.stop())
    this.mic?.disconnect()
    this.stream = null
    this.mic = null
  }
  /** The phone locked, a real call came in, or they switched away. */
  hold() {
    if (this.view.phase === 'held') return
    this.hangUp()
    this.show({ phase: 'held', speaking: false, hearing: false, camera: false, taking: false })
  }
  end() {
    this.hangUp()
    this.level = null
    this.changed = () => {}
  }
}
