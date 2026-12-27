// Runs the offline voice test: speaks each question, listens, reads the answer
// back, takes the photos. The screen (VoiceTest.tsx) only draws its state.
import { asCommand, asFix, showAnswer, type AnswerValue } from '@/lib/guided-voice/answers'
import { isSure, type Heard } from '@/lib/guided-voice/match'
import { VOICE_FILES, type FromWorker, type ListenFor, type ToWorker } from '@/lib/guided-voice/protocol'
import { questionsFor, type Question } from '@/lib/guided-voice/questions'
import type { CaughtAt, Pace, Result, Run } from '@/lib/guided-voice/results'
import { LINES, readBack } from '@/lib/guided-voice/speech'

export type Phase = 'starting' | 'speaking' | 'listening' | 'hearing' | 'tap' | 'paused' | 'check' | 'finished'
export type Lens = 'wide' | 'normal'
/** 4:3 like the phone's own photos: 16:9 cuts the top and bottom off a room. */
const PICTURE = { width: { ideal: 1920 }, height: { ideal: 1440 } }

export type View = {
  phase: Phase
  question: Question | null
  step: number
  steps: number
  /** The answer just taken, shown large while it's read back. */
  answer: string | null
  /** Fast mode: the answer before, still on show while the next question is asked. */
  last: { label: string; text: string } | null
  /** The end check: every answer, to look over in one go. */
  check: { id: string; label: string; text: string }[] | null
  note: string | null
  quiet: boolean
  photo: string | null
  /** Which lens, or null when the phone gives no choice. */
  lens: Lens | null
  problem: string | null
}

export type Tap = { type: 'value'; value: AnswerValue } | { type: 'text'; text: string } | { type: 'fix'; id: string } | { type: 'take' | 'skip' | 'back' | 'repeat' | 'quiet' | 'done' }
/** next: on to the following question. redo: ask this one again. */
type Went = 'next' | 'back' | 'redo'
type Event = { from: 'tap'; tap: Tap } | { from: 'voice'; heard: Heard; ms: number } | { from: 'speech' } | { from: 'described'; text: string; seconds: number } | { from: 'time' }

const CORRECT_WITHIN_MS = 1700

class Stopped extends Error {}

export class VoiceRun {
  view: View = { phase: 'starting', question: null, step: 0, steps: questionsFor({}).length, answer: null, last: null, check: null, note: null, quiet: false, photo: null, lens: null, problem: null }
  stream: MediaStream | null = null
  video: HTMLVideoElement | null = null
  readonly run: Run
  private results = new Map<string, Result>()
  private answers: Record<string, AnswerValue | undefined> = {}
  private index = 0
  private events: Event[] = []
  private wake: (() => void) | null = null
  /** Fast mode: the question just answered, which can still be put right. */
  private earlier: string | null = null
  /** From the end check: put this one right, then go back to the check. */
  private fixing = false
  private redoing = false
  private asked = new Set<string>()
  private listenId = 0
  private listening = false
  private active: ListenFor['mode'] | null = null
  private playing: AudioBufferSourceNode | null = null
  private endPlaying: (() => void) | null = null
  private generation = 0
  private spentMs = 0
  private startedAt = 0
  private listenFrom: number | null = null
  private mic: AudioWorkletNode | null = null
  private picture: MediaStream | null = null
  private lenses: { wide?: string; normal?: string; zoom?: boolean } = {}

  constructor(
    private worker: Worker,
    private audio: AudioContext,
    private voice: { index: Record<string, [number, number]>; data: ArrayBuffer },
    place: string,
    private pace: Pace,
    private changed: (v: View) => void,
    private finished: (run: Run) => void,
  ) {
    this.run = { at: new Date().toISOString(), place, pace, seconds: 0, results: [] }
    worker.onmessage = (e: MessageEvent<FromWorker>) => this.fromWorker(e.data)
  }

  private show(part: Partial<View>) {
    this.view = { ...this.view, ...part }
    this.changed(this.view)
  }

  private toWorker(m: ToWorker, move: Transferable[] = []) {
    this.worker.postMessage(m, move)
  }

  private fromWorker(m: FromWorker) {
    if (m.type === 'error') this.show({ problem: m.message })
    else if (m.type === 'ready' || m.id !== this.listenId || !this.listening) return
    else if (m.type === 'speech') {
      this.show({ phase: 'hearing' })
      if (this.active === 'correction') this.push({ from: 'speech' })
    } else if (m.type === 'heard') this.push({ from: 'voice', heard: m.heard, ms: m.ms })
    else this.push({ from: 'described', text: m.text, seconds: m.seconds })
  }

  private push(e: Event) {
    this.events.push(e)
    this.wake?.()
  }

  /** The next thing that happens, or nothing within the time. */
  private async next(generation: number, withinMs?: number): Promise<Event> {
    const until = withinMs === undefined ? Infinity : performance.now() + withinMs
    for (;;) {
      if (generation !== this.generation) throw new Stopped()
      const e = this.events.shift()
      if (e) return e
      const left = until - performance.now()
      if (left <= 0) return { from: 'time' }
      await new Promise<void>(resolve => {
        const t = left === Infinity ? null : setTimeout(resolve, left)
        this.wake = () => { if (t) clearTimeout(t); resolve() }
      })
      this.wake = null
    }
  }

  tap(tap: Tap) {
    if (tap.type === 'quiet') {
      this.show({ quiet: !this.view.quiet })
      this.stopPlaying()
    } else if (tap.type !== 'repeat' || !this.view.quiet) this.stopPlaying()
    this.push({ from: 'tap', tap })
  }

  private get fast() {
    return this.pace === 'fast'
  }

  /** In fast mode a soft click stands in for "got it". */
  private click() {
    if (this.view.quiet) return
    const at = this.audio.currentTime
    const tone = this.audio.createOscillator()
    const level = this.audio.createGain()
    tone.frequency.setValueAtTime(880, at)
    tone.frequency.setValueAtTime(1320, at + 0.05)
    level.gain.setValueAtTime(0.12, at)
    level.gain.exponentialRampToValueAtTime(0.001, at + 0.13)
    tone.connect(level).connect(this.audio.destination)
    tone.start(at)
    tone.stop(at + 0.14)
  }

  private ask(q: Question): string {
    return this.fast ? q.short ?? q.ask : q.ask
  }

  private stopPlaying() {
    this.playing?.stop()
    this.endPlaying?.()
  }

  /** Speaks, unless quiet. A tap cuts it short. The microphone is off meanwhile. */
  private async say(generation: number, lines: string[]) {
    this.stopListening()
    this.listenFrom = null
    if (generation !== this.generation) throw new Stopped()
    if (this.view.quiet || this.events.some(e => e.from === 'tap')) return
    this.show({ phase: 'speaking' })
    for (const line of lines) {
      const at = this.voice.index[line]
      if (!at) continue
      const sound = await this.audio.decodeAudioData(this.voice.data.slice(at[0], at[0] + at[1]))
      if (generation !== this.generation) throw new Stopped()
      if (this.view.quiet || this.events.some(e => e.from === 'tap')) return
      await new Promise<void>(resolve => {
        const source = this.audio.createBufferSource()
        source.buffer = sound
        source.connect(this.audio.destination)
        // If the phone never reports the end, carry on anyway
        const t = setTimeout(resolve, sound.duration * 1000 + 1500)
        this.endPlaying = () => { clearTimeout(t); resolve() }
        source.onended = this.endPlaying
        this.playing = source
        source.start()
      })
      this.playing = null
      this.endPlaying = null
    }
    // Let the speaker go silent, so it doesn't hear itself
    await new Promise(r => setTimeout(r, 120))
  }

  private listen(listenFor: ListenFor) {
    if (this.view.quiet || !this.mic) {
      this.show({ phase: 'tap' })
      return
    }
    this.listenId++
    this.active = listenFor.mode
    this.toWorker({ type: 'listen', id: this.listenId, listenFor })
    this.listening = true
    this.listenFrom = performance.now()
    this.show({ phase: 'listening' })
  }

  private stopListening() {
    if (this.listening) this.toWorker({ type: 'stop' })
    this.listening = false
    this.active = null
  }

  private async openCamera() {
    this.closeCamera()
    const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession
    if (session) session.type = 'play-and-record'
    const sound = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    const picture = { facingMode: 'environment', ...PICTURE }
    let problem: string | null = null
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: sound, video: picture })
    } catch {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ audio: sound })
        problem = 'The camera is blocked, so photos will be skipped.'
      } catch {
        this.stream = null
        problem = 'The microphone is blocked. Allow it for this site, or carry on by tapping.'
      }
    }
    await this.audio.resume()
    if (this.stream?.getAudioTracks().length) {
      this.mic = new AudioWorkletNode(this.audio, 'mic', { numberOfOutputs: 0 })
      this.mic.port.onmessage = (e: MessageEvent<Float32Array>) => {
        if (this.listening) this.toWorker({ type: 'audio', samples: e.data, rate: this.audio.sampleRate }, [e.data.buffer])
      }
      this.audio.createMediaStreamSource(this.stream).connect(this.mic)
    }
    this.show({ problem, quiet: this.mic ? this.view.quiet : true })
    const track = this.stream?.getVideoTracks()[0]
    if (!track) return
    this.picture = new MediaStream([track])
    await this.showPicture()
    await this.findLenses(track)
    // Rooms need the 0.5x lens: at 1x a bathroom doesn't fit in the photo
    if (this.lenses.wide || this.lenses.zoom) await this.useLens('wide')
  }

  /** iPhone lists each lens by name, once the camera is allowed. Others may offer zoom below 1. */
  private async findLenses(track: MediaStreamTrack) {
    const cameras = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter(d => d.kind === 'videoinput')
    const wide = cameras.find(d => /ultra.?wide/i.test(d.label) && !/front/i.test(d.label))
    const normal = cameras.find(d => /^back camera$/i.test(d.label)) ?? cameras.find(d => /back/i.test(d.label) && !/ultra|tele|dual|triple/i.test(d.label))
    const zoom = (track.getCapabilities?.() as { zoom?: { min: number } } | undefined)?.zoom
    this.lenses = wide && normal ? { wide: wide.deviceId, normal: normal.deviceId } : { zoom: !!zoom && zoom.min < 1 }
  }

  async useLens(lens: Lens) {
    const now = this.picture?.getVideoTracks()[0]
    if (!now) return
    try {
      if (this.lenses.zoom) {
        const { min } = (now.getCapabilities() as { zoom: { min: number } }).zoom
        await now.applyConstraints({ advanced: [{ zoom: lens === 'wide' ? min : 1 } as MediaTrackConstraintSet] })
      } else {
        const id = this.lenses[lens]
        if (!id) return
        // One lens at a time on iPhone. The microphone carries on in its own stream.
        now.stop()
        const next = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: id }, ...PICTURE } })
        if (!this.stream) return next.getTracks().forEach(t => t.stop())
        this.picture = next
        await this.showPicture()
      }
      this.show({ lens })
    } catch {
      this.lenses = {}
      this.show({ lens: null, note: 'This phone wouldn’t change lens' })
      if (now.readyState === 'live') return
      const back = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', ...PICTURE } }).catch(() => null)
      if (!this.stream) return back?.getTracks().forEach(t => t.stop())
      this.picture = back
      await this.showPicture()
    }
  }

  private async showPicture() {
    if (!this.video) return
    this.video.srcObject = this.picture
    await this.video.play().catch(() => {})
    const { width, height } = this.picture?.getVideoTracks()[0]?.getSettings() ?? {}
    if (width && height) this.run.camera = `${width} x ${height}`
  }

  private closeCamera() {
    this.stream?.getTracks().forEach(t => t.stop())
    this.picture?.getTracks().forEach(t => t.stop())
    this.mic?.disconnect()
    this.stream = null
    this.picture = null
    this.mic = null
  }

  async start() {
    const generation = ++this.generation
    this.events = []
    this.startedAt = performance.now()
    this.show({ phase: 'starting', answer: null, note: null })
    try {
      await this.openCamera()
      await this.loop(generation)
    } catch (err) {
      if (!(err instanceof Stopped)) this.show({ problem: err instanceof Error ? err.message : String(err) })
    }
  }

  /** The phone locked, a call came in, or they switched away. */
  pause() {
    if (this.view.phase === 'finished' || this.view.phase === 'paused') return
    this.spentMs += performance.now() - this.startedAt
    this.end()
    this.show({ phase: 'paused' })
  }

  end() {
    this.generation++
    this.stopListening()
    this.stopPlaying()
    this.closeCamera()
    this.wake?.()
  }

  private async loop(generation: number) {
    for (;;) {
      const list = questionsFor(this.answers)
      // After a fix at the end check: only what it opened up, such as the damage questions
      if (this.fixing && !this.redoing) this.index = list.findIndex(x => !this.asked.has(x.id))
      const q = this.index < 0 ? undefined : list[this.index]
      if (!q) {
        const id = this.fast ? await this.endCheck(generation, list) : null
        if (!id) break
        this.fixing = this.redoing = true
        this.index = list.findIndex(x => x.id === id)
        continue
      }
      this.show({ question: q, step: this.index + 1, steps: list.length, answer: null, note: null })
      const went: Went = q.step === 'photo' ? await this.photo(generation, q) : q.step === 'describe' ? await this.describe(generation, q) : await this.answer(generation, q)
      if (went === 'redo') {
        // The last answer changed, so the list may have too
        const now = questionsFor(this.answers)
        this.index = now.findIndex(x => x.id === this.earlier) + 1
        continue
      }
      this.redoing = false
      if (went === 'next') this.asked.add(q.id)
      if (went === 'back' || q.step !== 'answer') { this.earlier = null; this.show({ last: null }) }
      this.index = went === 'back' ? Math.max(0, this.index - 1) : this.index + 1
    }
    this.run.seconds = Math.round((this.spentMs + performance.now() - this.startedAt) / 1000)
    const kept = new Set(questionsFor(this.answers).map(q => q.id))
    this.run.results = [...this.results.values()].filter(r => kept.has(r.id))
    await this.say(generation, [LINES.finished])
    this.end()
    this.show({ phase: 'finished' })
    this.finished(this.run)
  }

  /** Everything on one screen, so a wrong size that wasn't read aloud is seen. Returns one to put right. */
  private async endCheck(generation: number, list: Question[]): Promise<string | null> {
    this.fixing = false
    this.earlier = null
    const check = list.flatMap(q => {
      if (q.step !== 'answer') return []
      const value = this.answers[q.id]
      return [{ id: q.id, label: (q.short ?? q.ask).replace(/[?.]$/, ''), text: value === undefined ? 'Skipped' : showAnswer(q.kind, value) }]
    })
    this.show({ question: null, last: null, answer: null, note: null, check })
    await this.say(generation, [LINES.check])
    this.show({ phase: 'check' })
    for (;;) {
      const e = await this.next(generation)
      if (e.from !== 'tap') continue
      if (e.tap.type === 'fix') { this.show({ check: null }); return e.tap.id }
      if (e.tap.type === 'done') { this.show({ check: null }); return null }
    }
  }

  private keep(q: Question, r: Partial<Result>) {
    const before = this.results.get(q.id)
    const next: Result = { id: q.id, value: null, how: 'skipped', retries: 0, corrected: false, heard: [], ms: null, ...r }
    // Skipped while putting it right: leave it as it was
    if (this.fixing && before && next.value === null) return
    if (before?.caught === 'next question') {
      Object.assign(next, { how: before.how, retries: before.retries, corrected: true, caught: before.caught, heard: [...before.heard, ...next.heard], sure: before.sure })
    } else if (this.fixing && before && before.value !== next.value) {
      Object.assign(next, { how: before.how === 'skipped' ? next.how : before.how, retries: before.retries, heard: [...before.heard, ...next.heard], corrected: before.how === 'voice' || before.corrected, caught: 'end check' satisfies CaughtAt, sure: before.sure })
    }
    this.results.set(q.id, next)
  }

  /** Fast mode, while the next question is up: "no, three point nine", or "that's wrong". */
  private async fixEarlier(generation: number, heard: Heard): Promise<Went | null> {
    const q = questionsFor(this.answers).find(x => x.id === this.earlier)
    const fix = q?.step === 'answer' && heard.result === 'clear' && heard.value !== null ? asFix(q.kind, heard.value) : null
    const was = q && this.results.get(q.id)
    if (!fix || q?.step !== 'answer' || !was) return null
    Object.assign(was, { corrected: true, caught: 'next question' satisfies CaughtAt, heard: [...was.heard, heard.raw] })
    if (fix.value === null) return 'back'
    was.value = this.answers[q.id] = fix.value
    this.show({ last: { label: (q.short ?? q.ask).replace(/[?.]$/, ''), text: showAnswer(q.kind, fix.value) } })
    await this.say(generation, readBack(q.kind, fix.value))
    return 'redo'
  }

  private async answer(generation: number, q: Extract<Question, { step: 'answer' }>): Promise<Went> {
    const heard: string[] = []
    let retries = 0
    let corrected = false
    let ms: number | null = null
    let tapped: string | undefined
    let caught: CaughtAt | undefined
    let sure = false
    let ask = q.screenOnly ? [LINES.onScreen] : [this.ask(q)]
    for (;;) {
      await this.say(generation, ask)
      if (q.screenOnly) this.show({ phase: 'tap' })
      else this.listen({ mode: 'answer', question: q.id, ...(this.earlier ? { earlier: this.earlier } : {}) })
      const e = await this.next(generation)
      let value: AnswerValue
      let how: Result['how']
      if (e.from === 'tap') {
        const t = e.tap
        if (t.type === 'skip') { this.keep(q, { heard, retries }); return 'next' }
        if (t.type === 'back') return 'back'
        if (t.type === 'repeat') { ask = [q.ask]; continue }
        if (t.type === 'quiet') { ask = [q.again ?? q.ask]; continue }
        if (t.type !== 'value') continue
        value = t.value
        how = 'tapped'
        tapped = this.view.quiet ? 'in quiet mode' : this.listenFrom === null ? 'while it was asking' : `after ${((performance.now() - this.listenFrom) / 1000).toFixed(1)} s of listening`
      } else if (e.from === 'voice') {
        const h = e.heard
        const went = await this.fixEarlier(generation, h)
        if (went) return went
        heard.push(h.raw || '(nothing)')
        const command = h.result === 'clear' && h.value !== null ? asCommand(h.value) : null
        if (command === 'back') return 'back'
        if (command === 'skip') { this.keep(q, { heard, retries }); return 'next' }
        if (command === 'repeat') { ask = [q.ask]; continue }
        if (command === 'quiet') { this.show({ quiet: true }); ask = []; continue }
        if (h.result !== 'clear' || h.value === null) {
          retries++
          this.show({ note: "Didn't catch that" })
          ask = retries >= 3 ? [LINES.sorry, LINES.tap] : retries === 2 ? [LINES.sorry, q.again ?? q.ask] : [LINES.sorry, LINES.again]
          continue
        }
        value = h.value
        how = 'voice'
        ms = e.ms
        sure = this.fast && !retries && !corrected && isSure(h)
      } else continue

      // Read it back, with a moment to say "no, three point nine"
      for (;;) {
        this.show({ answer: showAnswer(q.kind, value), note: null })
        if (q.screenOnly || how === 'tapped' || sure) break
        await this.say(generation, readBack(q.kind, value))
        const fix = await this.correction(generation, q.id, heard)
        if (fix === 'keep') break
        corrected = true
        caught = 'read-back'
        if (fix === 'ask') { how = 'skipped'; break }
        if (fix === 'back') return 'back'
        if (typeof fix === 'object' && fix.tapped) how = 'tapped'
        value = (fix as { value: AnswerValue }).value
      }
      if (how === 'skipped') { this.show({ answer: null }); ask = [LINES.whatIsIt]; continue }
      this.answers[q.id] = value
      this.keep(q, { value, how, retries, corrected, heard, ms, ...(caught ? { caught } : {}), ...(sure ? { sure } : {}), ...(tapped && how === 'tapped' && !q.screenOnly ? { tapped } : {}) })
      if (this.fast) {
        this.earlier = q.screenOnly ? null : q.id
        this.show({ last: q.screenOnly ? null : { label: (q.short ?? q.ask).replace(/[?.]$/, ''), text: showAnswer(q.kind, value) } })
        if (how === 'tapped' || sure) this.click()
      } else if (how === 'tapped' || q.screenOnly) await this.next(generation, 350)
      return 'next'
    }
  }

  private async correction(generation: number, question: string, heard: string[]): Promise<'keep' | 'ask' | 'back' | { value: AnswerValue; tapped?: boolean }> {
    for (let turn = 0; turn < 2; turn++) {
      this.listen({ mode: 'correction', question })
      let e = await this.next(generation, turn ? 4000 : CORRECT_WITHIN_MS)
      if (e.from === 'speech') e = await this.next(generation, 14000)
      this.stopListening()
      if (e.from === 'time') return 'keep'
      if (e.from === 'tap') {
        const t = e.tap
        if (t.type === 'value') return { value: t.value, tapped: true }
        if (t.type === 'back') return 'back'
        return t.type === 'repeat' ? 'ask' : 'keep'
      }
      if (e.from !== 'voice') return 'keep'
      heard.push(e.heard.raw || '(nothing)')
      if (e.heard.result === 'clear' && e.heard.value !== null) {
        const command = asCommand(e.heard.value)
        if (command === 'back') return 'back'
        if (command) return 'ask'
        return e.heard.value === 'keep' ? 'keep' : { value: e.heard.value }
      }
      // Something was said, maybe a correction: check rather than carry on
      if (!turn) await this.say(generation, [LINES.right])
    }
    return 'keep'
  }

  private async photo(generation: number, q: Question): Promise<Went> {
    if (!this.stream?.getVideoTracks().length) return 'next'
    let ask = [this.ask(q)]
    for (;;) {
      await this.say(generation, ask)
      this.listen({ mode: 'photo', ...(this.earlier ? { earlier: this.earlier } : {}) })
      const e = await this.next(generation)
      if (e.from === 'voice') {
        const went = await this.fixEarlier(generation, e.heard)
        if (went) return went
      }
      let what: string | null = null
      if (e.from === 'tap') what = e.tap.type
      else if (e.from === 'voice') what = e.heard.result === 'clear' ? asCommand(e.heard.value ?? '') ?? String(e.heard.value) : null
      if (what === 'back') return 'back'
      if (what === 'skip') { this.keep(q, {}); return 'next' }
      if (what === 'quiet') { if (e.from === 'voice') this.show({ quiet: true }); ask = []; continue }
      if (what === 'repeat') { ask = [q.ask]; continue }
      // Talking to someone else is fine here: keep waiting
      if (what !== 'take') { ask = []; continue }
      this.takePhoto()
      this.keep(q, { value: 'photo', how: e.from === 'tap' ? 'tapped' : 'voice' })
      if (this.fast) this.click()
      else await this.say(generation, [LINES.gotPhoto])
      await this.next(generation, 500)
      this.show({ photo: null })
      return 'next'
    }
  }

  /** Shown for a moment to prove it worked. The test doesn't keep photos. */
  private takePhoto() {
    const v = this.video
    if (!v?.videoWidth) return
    const canvas = document.createElement('canvas')
    canvas.width = v.videoWidth
    canvas.height = v.videoHeight
    canvas.getContext('2d')?.drawImage(v, 0, 0)
    this.run.lens = this.view.lens ?? 'no choice'
    this.show({ photo: canvas.toDataURL('image/jpeg', 0.8) })
  }

  private async describe(generation: number, q: Question): Promise<Went> {
    let ask = [this.ask(q)]
    for (;;) {
      await this.say(generation, ask)
      this.listen({ mode: 'describe' })
      const e = await this.next(generation)
      if (e.from === 'described') {
        this.run.description = { text: e.text, seconds: e.seconds }
        await this.say(generation, [LINES.noted])
        return 'next'
      }
      if (e.from !== 'tap') continue
      if (e.tap.type === 'text') { this.run.description = { text: e.tap.text, seconds: 0 }; return 'next' }
      if (e.tap.type === 'skip') return 'next'
      if (e.tap.type === 'back') return 'back'
      if (e.tap.type === 'done') {
        this.toWorker({ type: 'finish' })
        const last = await this.next(generation, 8000)
        if (last.from === 'described') this.run.description = { text: last.text, seconds: last.seconds }
        return 'next'
      }
      ask = e.tap.type === 'repeat' ? [q.ask] : []
    }
  }
}

export async function loadVoice() {
  const [index, data] = await Promise.all([
    fetch(`${VOICE_FILES}voice.json`).then(r => r.json() as Promise<Record<string, [number, number]>>),
    fetch(`${VOICE_FILES}voice.bin`).then(r => r.arrayBuffer()),
  ])
  return { index, data }
}

/** Starts the phone's speech recognition. Resolves once it can listen. */
export async function startWorker(): Promise<Worker> {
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
  const worker = new Worker(new URL('./recogniser.worker.ts', import.meta.url), { type: 'module' })
  return new Promise((resolve, reject) => {
    const fail = (why: string) => { worker.terminate(); reject(new Error(why)) }
    worker.onmessage = (e: MessageEvent<FromWorker>) => {
      if (e.data.type === 'ready') resolve(worker)
      else if (e.data.type === 'error') fail(e.data.message)
    }
    worker.onerror = () => fail('The speech part would not start on this phone.')
    const load: ToWorker = { type: 'load', files: { runtime, runtimeWasm, wasm, model, detector, pieces } }
    worker.postMessage(load, [wasm, model, detector])
  })
}
