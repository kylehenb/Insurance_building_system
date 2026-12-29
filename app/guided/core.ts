// A call: the camera, the microphone, the screen's state and saving. Who's on
// the other end is up to OfflineCall (call.ts) and LiveCall (live-call.ts).
// CallScreen.tsx only draws the state, so both look the same.
import { answer, itemsFor, roomById, unanswer, valueOf, type Inspection } from '@/lib/guided-inspection/checklist'
import type { Stage } from '@/lib/guided-inspection/guide'
import { EXTRA_PHOTO, showValue, type Item, type Option, type Room, type Value } from '@/lib/guided-inspection/items'
import { Camera, PICTURE, type Lens } from '@/lib/guided-voice/camera'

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
  /** Instead of Listening or Talking, such as Reconnecting. */
  status?: string
  over: boolean
}
export type Place = { stage: Stage; room: string | null }
export type Keep = (now: () => { inspection: Inspection; place: Place }, photo?: { file: File; room: string; item: string; note?: string }) => Promise<boolean>

export const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8)

export abstract class Call {
  view: View = { phase: 'connecting', caption: '', speaking: false, hearing: false, muted: false, silent: false, camera: false, lens: null, room: null, noted: [], taps: [], taking: false, problem: null, over: false }
  readonly camera = new Camera(lens => this.show({ lens }))
  /** The glow follows whoever is talking. */
  level: ((who: 'you' | 'guide', loud: number) => void) | null = null
  protected out: AnalyserNode
  protected timer: ReturnType<typeof setInterval> | null = null
  /** Goes up whenever it starts, stops or says something new, so nothing old carries on. */
  protected turn = 0
  protected playing: AudioBufferSourceNode[] = []
  /** Something is open over the call: don't prompt. */
  protected busy = false
  private stream: MediaStream | null = null
  private mic: AudioWorkletNode | null = null
  private keys = 0

  constructor(protected audio: AudioContext, private changed: (v: View) => void, protected keep: Keep) {
    this.out = audio.createAnalyser()
    this.out.fftSize = 512
    this.out.connect(audio.destination)
  }

  abstract inspection: Inspection
  protected abstract place(): Place
  /** The microphone and camera are on. */
  protected abstract begin(turn: number): void
  protected abstract stopped(): void
  protected abstract hear(samples: Float32Array, loud: number): void
  protected abstract listening(): boolean
  /** Forget what's half heard. */
  protected abstract deaf(): void
  abstract tapped(value: string): void
  abstract typed(text: string): void
  abstract goTo(room: string): void
  abstract snap(): Promise<void>
  /** A tap on the words: stop talking and listen. */
  abstract interrupt(): void

  protected show(part: Partial<View>) {
    this.view = { ...this.view, ...part }
    this.changed(this.view)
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
    this.begin(turn)
    if (track) await this.camera.use(track)
  }

  protected fromMic(samples: Float32Array) {
    if (this.busy || this.view.muted || this.view.phase !== 'live' || !this.listening()) return
    let sum = 0
    for (let i = 0; i < samples.length; i += 4) sum += samples[i] * samples[i]
    const loud = Math.min(1, Math.sqrt((sum * 4) / samples.length) * 9)
    if (!this.view.speaking) this.level?.('you', loud)
    this.hear(samples, loud)
  }

  protected now = () => ({ inspection: this.inspection, place: this.place() })
  protected async save() {
    const ok = await this.keep(this.now)
    if (!ok) this.show({ problem: 'The phone isn’t saving. Free up some space, and keep this open.' })
    else if (this.view.problem?.startsWith('The phone isn’t')) this.show({ problem: null })
  }

  /** Shows what was just written down, for a moment. */
  protected note(done: { room: string; item: string }[], quiet = false) {
    if (!done.length) return
    const same = (a: { room: string; item: string }) => (b: { room: string; item: string }) => a.room === b.room && a.item === b.item
    const fresh = done.filter((d, k) => !done.slice(k + 1).some(same(d)))
      .map(n => ({ key: ++this.keys, ...n, text: this.describe(n.room, n.item), fixable: this.lookUp(n.room, n.item)?.item.kind === 'answer' }))
    this.show({ noted: [...this.view.noted.filter(n => !done.some(same(n))), ...fresh].slice(-4) })
    if (!quiet) this.click()
    const keys = fresh.map(n => n.key)
    setTimeout(() => this.show({ noted: this.view.noted.filter(n => !keys.includes(n.key)) }), 6000)
  }

  protected describe(roomId: string, itemId: string): string {
    const room = roomById(this.inspection, roomId)
    const item = itemId === 'extra' ? EXTRA_PHOTO : this.lookUp(roomId, itemId)?.item
    if (itemId === 'plumbing') return 'Plumber’s work'
    if (!room || !item) return itemId === 'notes' ? 'Noted' : itemId
    if (item.kind === 'photo') return item.short
    if (itemId === 'condition') return room.condition === 'dry' ? 'Dry' : 'Wet or damaged'
    const v = valueOf(room, item)
    // Free talk is written down roughly: no use showing it
    return v === undefined || item.input.type === 'text' ? `${item.short}: noted` : `${item.short.replace(/\?$/, '')}: ${showValue(item, v)}`
  }

  attach(video: HTMLVideoElement | null) { this.camera.video = video }
  onLevel(f: Call['level']) { this.level = f }
  lookUp(roomId: string, itemId: string): { room: Room; item: Item } | null {
    const room = roomById(this.inspection, roomId)
    // Said about a dry room, it's still kept, and still shown
    const item = room && [...itemsFor(room), ...itemsFor({ ...room, condition: 'affected' })].find(i => i.id === itemId)
    return item ? { room, item } : null
  }
  rooms = () => this.inspection.rooms
  /** While they put something right by hand. */
  pauseFor(busy: boolean) { this.busy = busy; this.deaf() }
  /** Something noted wrongly: changed by hand, or taken out. */
  put(room: string, item: string, value: Value | null) {
    const i = this.inspection
    this.inspection = value === null ? unanswer(i, room, item) : answer(i, room, item, value)
    this.show({ noted: this.view.noted.filter(n => n.room !== room || n.item !== item) })
    void this.save()
  }

  /** Takes what the camera shows. Kept on the phone before it's ticked off. */
  protected async take(place: (closeUp: boolean) => { room: string; item: string; note?: string } | null) {
    if (this.view.taking || this.view.phase !== 'live') return
    const canvas = this.camera.grab()
    if (!canvas) return
    this.show({ taking: true })
    this.click(true)
    const closeUp = this.view.lens === 'normal'
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.95))
    canvas.width = canvas.height = 0
    const before = this.inspection
    let saved = false
    const at = blob && place(closeUp)
    if (blob && at) {
      saved = await this.keep(this.now, { file: new File([blob], 'photo.jpg', { type: 'image/jpeg' }), ...at })
      if (!saved) {
        const had = roomById(before, at.room)?.photos.includes(at.item)
        const drop = <T extends { id: string; photos: string[] }>(r: T): T => (r.id === at.room && !had ? { ...r, photos: r.photos.filter(p => p !== at.item) } : r)
        this.inspection = { ...this.inspection, job: drop(this.inspection.job), rooms: this.inspection.rooms.map(drop) }
      }
    }
    this.show({ taking: false, ...(saved ? {} : { problem: 'That photo wasn’t saved. Free up some space on the phone, then take it again.' }) })
  }

  /** A soft click: got it. Lower for a photo. */
  protected click(shutter = false) {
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

  protected hush() {
    for (const p of this.playing) { p.onended = null; try { p.stop() } catch { /* already over */ } }
    this.playing = []
  }

  mute(muted: boolean) { this.deaf(); this.show({ muted, hearing: false }) }
  silence(silent: boolean) { if (silent) this.interrupt(); this.show({ silent }) }

  protected hangUp() {
    this.turn++
    this.hush()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.stopped()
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
