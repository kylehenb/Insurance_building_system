// The call with signal: a live AI that sees, hears and talks. It writes things
// down through the tools in lib/guided-inspection/live.ts, so every fact is
// kept on the phone just as in the offline call.
import type { LiveServerMessage, Session } from '@google/genai'
import type { Inspection } from '@/lib/guided-inspection/checklist'
import { roomById } from '@/lib/guided-inspection/checklist'
import { catchUp, nudge, placePhoto, runTool, ticked, type LiveState } from '@/lib/guided-inspection/live'
import { Resampler } from '@/lib/guided-voice/audio'
import { Call, newId, type Keep, type Place, type View } from './core'

const TALK_RATE = 24000
/** How long the quiet lasts before the AI is asked to help. Longer once it has. */
const QUIET_MS = 9000
const QUIET_AGAIN_MS = 22000
const MOST_NUDGES = 3
/** About this much sound means someone's talking. */
const TALKING = 0.22
/** Pieces of sound kept while connecting: roughly the last 20 seconds. */
const MOST_WAITING = 250
const WIND_DOWN_MS = 4000
const FORGOTTEN_MS = 50 * 60_000
const PICTURE_SIDE = 768
/** With nothing moving, a picture this often is enough. */
const STILL_MS = 5000
/** While things move. Pictures are most of what a call costs. */
const MOVING_MS = 2000

export const PASSCODE = 'guided-live-passcode'
export const VOICE = 'guided-live-voice'
const chosenVoice = () => { try { return localStorage.getItem(VOICE) ?? undefined } catch { return undefined } }
type Split = { sound: number; picture: number; text: number }
type Counted = { modality?: string; tokenCount?: number }[] | undefined
/** What the tokens were. Any not explained count as sound, the dearest. */
function split(total = 0, parts: Counted): Split {
  const of = (...m: string[]) => (parts ?? []).reduce((n, p) => n + (m.includes(p.modality ?? '') ? p.tokenCount ?? 0 : 0), 0)
  const picture = of('VIDEO', 'IMAGE'), text = of('TEXT')
  return { sound: Math.max(0, total - picture - text), picture, text }
}
const sum = (a: Split, b: Split, times = 1): Split => ({ sound: a.sound + b.sound * times, picture: a.picture + b.picture * times, text: a.text + b.text * times })
const none = (): Split => ({ sound: 0, picture: 0, text: 0 })
/** Wrong: ask again next time. */
const forgetPasscode = () => { try { localStorage.removeItem(PASSCODE) } catch { /* nothing kept */ } }

export const askLive = (body: Record<string, unknown>) =>
  fetch('/api/guided/live', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: true })

const base64 = (bytes: Uint8Array) => {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
const pcm = (x: Float32Array) => {
  const out = new Int16Array(x.length)
  for (let i = 0; i < x.length; i++) out[i] = Math.max(-1, Math.min(1, x[i])) * 32767
  return base64(new Uint8Array(out.buffer))
}

/** An ended call writes for a few seconds more. A new one takes over from it at once. */
let latest: { drop: () => void } | null = null

export class LiveCall extends Call {
  private state: LiveState
  /** Set once it's ready to listen. */
  private session: Session | null = null
  private opening: Session | null = null
  /** Goes up with each connection: a late message from an old one is ignored. */
  private line = 0
  private handle: string | null = null
  private failures = 0
  private plain = false
  private greeted: boolean
  private resampler: Resampler | null = null
  /** When the last of its voice finishes, on the audio clock. */
  private playsUntil = 0
  private newWords = true
  private lastAt = Date.now()
  private nudges = 0
  /** Things the AI should know, sent along with the next reply it gets. */
  private news: string[] = []
  private used = { input: none(), output: none(), cached: none() }
  private model: string | null = null
  private since = 0
  private frame = document.createElement('canvas')
  private tiny = document.createElement('canvas')
  private lastPicture: { at: number; look: Uint8ClampedArray } | null = null
  private pictures: ReturnType<typeof setInterval> | null = null
  /** Said before the line was open, such as straight after Start. Sent once it is. */
  private waiting: string[] = []
  private waitingWords = false
  /** Paused, with the line kept a few seconds so the last thing said still gets written down. */
  private winding: ReturnType<typeof setTimeout> | null = null
  private pausedAt = 0

  constructor(private passcode: string, audio: AudioContext, inspection: Inspection, from: Place | undefined, changed: (v: View) => void, keep: Keep) {
    super(audio, changed, keep)
    latest?.drop()
    latest = { drop: () => this.drop() }
    this.state = { inspection, room: from?.room ?? null }
    this.greeted = inspection.rooms.length > 0 || inspection.job.photos.length > 0
  }

  get inspection() { return this.state.inspection }
  set inspection(inspection: Inspection) { this.state = { ...this.state, inspection } }
  protected place = (): Place => ({ stage: this.state.inspection.job.photos.includes('front') || this.state.room ? 'tour' : 'safe', room: this.state.room })
  protected listening = () => true
  protected deaf() { this.lastAt = Date.now() }

  protected begin(turn: number) {
    this.showRoom()
    this.nudges = 0
    this.lastAt = Date.now()
    // Google forgets a call an hour after it's left. The notes so far are sent instead
    if (this.pausedAt && Date.now() - this.pausedAt > FORGOTTEN_MS) this.handle = null
    if (this.winding && this.session) {
      clearTimeout(this.winding)
      this.winding = null
      this.pausedAt = 0
      this.show({ status: undefined })
      this.sendWaiting()
    } else void this.connect(turn)
    this.timer = setInterval(() => this.tick(), 100)
    this.pictures = setInterval(() => this.look(), 1000)
  }
  protected stopped() {
    if (this.pictures) clearInterval(this.pictures)
    this.pictures = null
    if (this.winding) return
    this.pausedAt = Date.now()
    if (!this.session) return this.drop()
    this.quiet()
    this.session.sendRealtimeInput({ audioStreamEnd: true })
    this.winding = setTimeout(() => this.drop(), WIND_DOWN_MS)
  }

  private async connect(turn: number) {
    const line = ++this.line
    this.opening = null
    this.isReady = false
    // Refused twice: the plainer settings, for the rest of the call
    if (this.failures > 1) this.plain = true
    const gone = () => line !== this.line
    this.show({ status: this.failures || this.greeted ? 'Reconnecting' : 'Connecting' })
    try {
      const [{ GoogleGenAI }, res] = await Promise.all([import('@google/genai'), askLive({ action: 'start', passcode: this.passcode, plain: this.plain, handle: this.handle ?? undefined, voice: chosenVoice() })])
      const got = (await res.json().catch(() => null)) as { pass?: string; model?: string; error?: string } | null
      if (gone()) return
      if (!res.ok || !got?.pass || !got.model) {
        // Trying again won't help
        if (res.status === 401) forgetPasscode()
        if (res.status === 401 || res.status === 429) return this.show({ status: 'Not connected', problem: got?.error ?? 'The live AI wouldn’t start.' })
        throw new Error(got?.error ?? 'The live AI didn’t answer.')
      }
      this.model = got.model
      const ai = new GoogleGenAI({ apiKey: got.pass, httpOptions: { apiVersion: 'v1beta' } })
      const session = await ai.live.connect({
        model: got.model,
        // Everything is set by the server, inside the pass
        config: {},
        callbacks: {
          onmessage: m => { if (!gone()) this.fromAi(m) },
          onerror: () => {},
          onclose: e => { if (!gone()) this.lost(this.turn, `${e.code} ${e.reason}`.trim()) },
        },
      })
      if (gone()) return session.close()
      this.opening = session
      if (this.isReady) this.ready()
    } catch (err) {
      if (!gone()) this.lost(turn, err instanceof Error ? err.message : '')
    }
  }

  /** Google has accepted the settings, which can be just before or after the line opens here. */
  private isReady = false
  private ready() {
    this.session = this.opening
    this.since = Date.now()
    this.failures = 0
    this.lastAt = Date.now()
    this.show({ status: undefined, problem: this.view.problem?.startsWith('The live AI') ? null : this.view.problem })
    if (!this.greeted && !this.waitingWords) this.tell('[App] The call has just started. Say hello.')
    else {
      const back = this.greeted ? `[App] The call is back after a break. Don't greet them again. Written down so far:\n${catchUp(this.state)}` : '[App] The call has just started.'
      // Back from a pause, or already talking: they lead, and it only needs to know
      if (this.pausedAt || this.waitingWords) this.session?.sendClientContent({ turns: `${back}\nWait for them to talk.`, turnComplete: false })
      else this.tell(`${back}\nCarry on in a few words from what you see.`)
    }
    this.pausedAt = 0
    this.sendWaiting()
    this.greeted = true
  }

  /** The line dropped, or never opened. Photos and typing still work while it tries again. */
  private lost(turn: number, why: string) {
    if (this.winding) return this.drop()
    this.drop(why || undefined)
    this.failures++
    // What it was resumed from may be what's wrong
    if (this.failures > 1) this.handle = null
    this.show({ status: 'Reconnecting', hearing: false, ...(this.failures > 2 ? { problem: 'The live AI can’t be reached. Keep taking photos, they’re still saved. It keeps trying.' + (why ? ` (${why.slice(0, 160)})` : '') } : {}) })
    setTimeout(() => { if (turn === this.turn) void this.connect(turn) }, Math.min(15000, 500 * 2 ** this.failures))
  }

  private drop(error?: string) {
    this.line++
    if (this.winding) clearTimeout(this.winding)
    this.winding = null
    const open = this.session ?? this.opening
    const talked = !!this.session
    this.session = this.opening = null
    this.quiet()
    if (talked || error) {
      void askLive({ action: 'ended', passcode: this.passcode, model: this.model, usage: this.used, seconds: talked ? (Date.now() - this.since) / 1000 : 0, error }).catch(() => {})
      this.used = { input: none(), output: none(), cached: none() }
    }
    try { open?.close() } catch { /* already closed */ }
  }

  private fromAi(m: LiveServerMessage) {
    if (m.setupComplete) { this.isReady = true; if (this.opening) this.ready() }
    const c = m.serverContent
    if (c?.interrupted) this.quiet()
    for (const p of c?.modelTurn?.parts ?? []) if (p.inlineData?.data && p.inlineData.mimeType?.startsWith('audio/')) this.play(p.inlineData.data)
    if (c?.outputTranscription?.text && !this.winding) {
      this.show({ caption: (this.newWords ? '' : this.view.caption) + c.outputTranscription.text })
      this.newWords = false
    }
    if (c?.turnComplete || c?.interrupted) this.newWords = true
    if (m.usageMetadata) {
      const u = m.usageMetadata
      const cached = split(u.cachedContentTokenCount, u.cacheTokensDetails)
      this.used.cached = sum(this.used.cached, cached)
      this.used.input = sum(sum(this.used.input, split(u.promptTokenCount, u.promptTokensDetails)), cached, -1)
      this.used.input.text += u.toolUsePromptTokenCount ?? 0
      this.used.output = sum(this.used.output, split(u.responseTokenCount, u.responseTokensDetails))
      this.used.output.text += u.thoughtsTokenCount ?? 0
    }
    if (m.sessionResumptionUpdate?.resumable && m.sessionResumptionUpdate.newHandle) this.handle = m.sessionResumptionUpdate.newHandle
    // About to be cut off: change over once it's finished its sentence
    if (m.goAway && !this.winding) this.changeOver(this.turn)
    if (m.toolCall?.functionCalls?.length) this.useTools(m.toolCall.functionCalls)
  }

  private changeOver(turn: number, tries = 0) {
    if (turn !== this.turn) return
    if (this.view.speaking && tries < 20) { setTimeout(() => this.changeOver(turn, tries + 1), 250); return }
    this.drop()
    void this.connect(turn)
  }

  private useTools(calls: { id?: string; name?: string; args?: Record<string, unknown> }[]) {
    const before = this.state
    const responses = calls.map(call => {
      const did = runTool(this.state, call.name ?? '', call.args ?? {}, newId)
      this.state = did.state
      this.note(did.noted)
      if (did.snap) { const { shows, ...at } = did.snap; void this.photograph(at, shows) }
      if (did.finished) this.show({ over: true })
      return { id: call.id, name: call.name, response: { ...did.reply, ...(this.news.length ? { also: this.news.splice(0) } : {}) }, scheduling: did.quiet ? 'SILENT' : 'WHEN_IDLE' }
    })
    this.session?.sendToolResponse({ functionResponses: responses as never })
    if (this.state.room !== before.room) { this.showRoom(); this.click() }
    if (this.state !== before) void this.save()
    this.lastAt = Date.now()
  }

  private showRoom() { this.show({ room: (this.state.room && roomById(this.state.inspection, this.state.room)?.name) || null }) }

  /** In words, which it answers as if they were said. */
  private tell(text: string) { this.session?.sendRealtimeInput({ text }) }

  protected hear(samples: Float32Array, loud: number) {
    if (loud > TALKING && !this.view.speaking) { this.lastAt = Date.now(); this.nudges = 0 }
    const hearing = loud > TALKING || (this.view.hearing && Date.now() - this.lastAt < 700)
    if (hearing !== this.view.hearing) this.show({ hearing })
    if (this.resampler?.rate !== this.audio.sampleRate) this.resampler = new Resampler(this.audio.sampleRate)
    const data = pcm(this.resampler.push(samples))
    if (this.session) return this.sendSound(data)
    this.waiting.push(data)
    if (this.waiting.length > MOST_WAITING) this.waiting.shift()
    if (loud > TALKING) this.waitingWords = true
  }
  private sendSound(data: string) { this.session?.sendRealtimeInput({ audio: { data, mimeType: 'audio/pcm;rate=16000' } }) }
  private sendWaiting() {
    this.waiting.splice(0).forEach(data => this.sendSound(data))
    this.waitingWords = false
  }

  /** A picture every two seconds while things move, fewer while they don't. Google hangs up after two minutes of nothing. */
  private look() {
    const v = this.camera.video
    if (!this.session || !v?.videoWidth || this.view.phase !== 'live') return
    const tiny = this.tiny.getContext('2d', { willReadFrequently: true })
    this.tiny.width = 24
    this.tiny.height = 24
    tiny?.drawImage(v, 0, 0, 24, 24)
    const look = tiny?.getImageData(0, 0, 24, 24).data
    if (!look) return
    const last = this.lastPicture
    if (last && Date.now() - last.at < MOVING_MS) return
    if (last && Date.now() - last.at < STILL_MS) {
      let change = 0
      for (let i = 0; i < look.length; i += 4) change += Math.abs(look[i + 1] - last.look[i + 1])
      if (change / (look.length / 4) < 5) return
    }
    this.lastPicture = { at: Date.now(), look }
    const size = Math.min(1, PICTURE_SIDE / Math.max(v.videoWidth, v.videoHeight))
    this.frame.width = Math.round(v.videoWidth * size)
    this.frame.height = Math.round(v.videoHeight * size)
    this.frame.getContext('2d')?.drawImage(v, 0, 0, this.frame.width, this.frame.height)
    this.session.sendRealtimeInput({ video: { data: this.frame.toDataURL('image/jpeg', 0.6).split(',')[1], mimeType: 'image/jpeg' } })
  }

  private play(data: string) {
    if (this.view.silent || this.winding) return
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0))
    const x = new Int16Array(bytes.buffer, 0, bytes.length >> 1)
    if (!x.length) return
    const buffer = this.audio.createBuffer(1, x.length, TALK_RATE)
    const out = buffer.getChannelData(0)
    for (let i = 0; i < x.length; i++) out[i] = x[i] / 32768
    const source = this.audio.createBufferSource()
    source.buffer = buffer
    source.connect(this.out)
    const at = Math.max(this.audio.currentTime + 0.08, this.playsUntil)
    source.start(at)
    this.playsUntil = at + buffer.duration
    this.playing.push(source)
    source.onended = () => { this.playing = this.playing.filter(p => p !== source) }
    if (!this.view.speaking) this.show({ speaking: true, hearing: false })
  }
  private quiet() {
    this.hush()
    this.playsUntil = 0
    if (this.view.speaking) { this.level?.('guide', 0); this.show({ speaking: false }) }
    this.lastAt = Date.now()
  }
  interrupt() { this.quiet() }

  private tick() {
    if (this.view.speaking) {
      this.lastAt = Date.now()
      if (this.audio.currentTime > this.playsUntil + 0.15) return this.quiet()
      const wave = new Uint8Array(this.out.fftSize)
      this.out.getByteTimeDomainData(wave)
      this.level?.('guide', Math.min(1, Math.max(...wave.map(w => Math.abs(w - 128))) / 70))
      return
    }
    if (!this.session || this.busy || this.view.taking || this.view.over || this.nudges >= MOST_NUDGES) return
    const quiet = Date.now() - this.lastAt
    if (quiet < (this.nudges ? QUIET_AGAIN_MS : QUIET_MS)) return
    this.nudges++
    this.lastAt = Date.now()
    this.tell([nudge(this.state, Math.round(quiet / 1000)), ...this.news.splice(0)].join(' '))
  }

  private photograph(at?: { room: string; item: string }, shows?: string) {
    return this.take(closeUp => {
      const place = at ?? placePhoto(this.state, closeUp)
      this.inspection = ticked(this.inspection, place)
      this.note([place], true)
      this.lastAt = Date.now()
      if (!at) this.news.push(`They took a photo with the button, filed as ${this.describe(place.room, place.item)}.`)
      return { ...place, note: place.item === 'extra' ? shows : undefined }
    })
  }
  snap = () => this.photograph()

  tapped() {}
  typed(text: string) { this.nudges = 0; this.tell(text) }
  goTo(name: string) {
    this.state = runTool(this.state, 'set_room', { name }, newId).state
    this.showRoom()
    this.click()
    void this.save()
    this.tell(`[App] The inspector tapped the screen: they are now in ${name}.`)
  }
}
