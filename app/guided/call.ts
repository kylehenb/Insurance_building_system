// The call with no signal: the phone's own listening, recorded lines, and the
// guide (lib/guided-inspection/guide.ts) deciding what to say.
import { itemsFor, roomById, type Inspection } from '@/lib/guided-inspection/checklist'
import { happened, newGuide, type Guide, type Happened } from '@/lib/guided-inspection/guide'
import type { Option } from '@/lib/guided-inspection/items'
import { readTyped, understand, type Heard } from '@/lib/guided-inspection/talk'
import { loadWorker, speechFiles, type Voice } from '@/lib/guided-voice/files'
import { Call, newId, type Keep, type Place, type View } from './core'
import type { FromListener, ToListener } from './listener.worker'

/** The recorded lines. Change the folder when they change. */
export const GUIDED_FILES = '/guided/v1/'

export const startListener = async () =>
  loadWorker(new Worker(new URL('./listener.worker.ts', import.meta.url), { type: 'module' }), await speechFiles())

export class OfflineCall extends Call {
  private guide: Guide

  constructor(private worker: Worker, audio: AudioContext, private voice: Voice, inspection: Inspection, from: Place | undefined, changed: (v: View) => void, keep: Keep) {
    super(audio, changed, keep)
    this.guide = newGuide(inspection, Date.now(), from)
    worker.onmessage = (e: MessageEvent<FromListener>) => this.fromWorker(e.data)
  }

  get inspection() { return this.guide.inspection }
  set inspection(inspection: Inspection) { this.guide = { ...this.guide, inspection } }
  protected place = (): Place => ({ stage: this.guide.stage, room: this.guide.room })
  protected begin() {
    this.deaf()
    this.happened({ type: 'start' })
    this.timer = setInterval(() => { if (!this.busy && !this.view.speaking && !this.view.hearing && !this.view.taking) this.happened({ type: 'tick' }) }, 500)
  }
  protected stopped() {}
  /** It can't tell its own voice from theirs. */
  protected listening = () => !this.view.speaking
  protected hear(samples: Float32Array) { this.toWorker({ type: 'audio', samples, rate: this.audio.sampleRate }, [samples.buffer]) }
  protected deaf() { this.guide = { ...this.guide, at: Date.now() }; this.toWorker({ type: 'clear' }) }

  private toWorker(m: ToListener, move: Transferable[] = []) { this.worker.postMessage(m, move) }

  private fromWorker(m: FromListener) {
    if (this.view.phase !== 'live') return
    if (m.type === 'speech') this.show({ hearing: true })
    else if (m.type === 'heard') {
      this.show({ hearing: false })
      if (m.raw) this.happened({ type: 'heard', heard: understand(m.found, this.guide.asked), raw: m.raw })
    } else if (m.type === 'error') this.show({ hearing: false, problem: 'It stopped hearing you. End the call and start it again. Everything so far is saved.' })
  }

  private happened(event: Happened) {
    const did = happened(this.guide, event, Date.now(), newId)
    const moved = did.guide.inspection !== this.guide.inspection || did.guide.room !== this.guide.room || did.guide.stage !== this.guide.stage
    const was = this.guide.room
    this.guide = did.guide
    const g = this.guide
    const part: Partial<View> = { room: (g.room && roomById(g.inspection, g.room)?.name) || null, taps: this.taps(), over: g.stage === 'over' }
    this.show(part)
    if (g.room !== was) {
      this.click()
      // The last room's words don't belong in this one
      if (!did.say.length) this.show({ caption: '' })
    }
    this.note(did.noted, g.room !== was)
    if (did.say.length) void this.say(did.say)
    if (did.snap) void this.snap()
    if (moved && event.type !== 'photo') void this.save()
    return did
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

  snap = () => this.take(closeUp => this.happened({ type: 'photo', closeUp }).photo)
  goTo(name: string) { this.happened({ type: 'heard', heard: [{ type: 'room', name }], raw: name }) }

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
  interrupt() {
    if (!this.view.speaking) return
    this.turn++
    this.hush()
    this.guide = { ...this.guide, at: Date.now() }
    this.show({ speaking: false })
  }
}
