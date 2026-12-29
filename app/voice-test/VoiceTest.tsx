'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { asCommand } from '@/lib/guided-voice/answers'
import type { Lens } from '@/lib/guided-voice/camera'
import { loadVoice } from '@/lib/guided-voice/files'
import { DOWNLOAD_MB, DOWNLOADS, VOICE_FILES } from '@/lib/guided-voice/protocol'
import { QUESTIONS } from '@/lib/guided-voice/questions'
import { firstTime, report, score, valueText, type Pace, type Run } from '@/lib/guided-voice/results'
import { startWorker, VoiceRun, type Tap, type View } from './run'
import './voice-test.css'

type Setup = 'checking' | 'needed' | 'downloading' | 'ready'
const PLACES = ['Quiet room', 'Noisy room', 'Quiet, with earbuds', 'Noisy, with earbuds']
const SAVED = 'voice-test-runs'

function savedRuns(): Run[] {
  try { return JSON.parse(localStorage.getItem(SAVED) ?? '[]') as Run[] } catch { return [] }
}

const STATUS: Record<View['phase'], string> = {
  starting: 'Starting', speaking: 'Asking', listening: 'Listening', hearing: 'Hearing you', tap: 'Tap or type your answer', check: 'Check your answers', paused: 'Paused', finished: 'Finished',
}

export default function VoiceTest() {
  const [setup, setSetup] = useState<Setup>('checking')
  const [progress, setProgress] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  const [place, setPlace] = useState(PLACES[0])
  const [pace, setPace] = useState<Pace>('fast')
  const [view, setView] = useState<View | null>(null)
  const [starting, setStarting] = useState(false)
  const [runs, setRuns] = useState<Run[]>([])
  const [open, setOpen] = useState<number | null>(null)
  const video = useRef<HTMLVideoElement>(null)
  const run = useRef<VoiceRun | null>(null)
  const worker = useRef<Promise<Worker> | null>(null)
  const audio = useRef<AudioContext | null>(null)

  useEffect(() => {
    const check = async () => {
      setRuns(savedRuns())
      if (!('serviceWorker' in navigator) || !('caches' in window)) {
        setProblem('This browser can’t keep the test for offline use. On iPhone, open it in Safari.')
        setSetup('needed')
        return
      }
      await navigator.serviceWorker.register('/voice-test-sw.js', { scope: '/voice-test' }).catch(() => null)
      const kept = await Promise.all(DOWNLOADS.map(f => caches.match(VOICE_FILES + f)))
      setSetup(kept.every(Boolean) ? 'ready' : 'needed')
    }
    void check()
    return () => run.current?.end()
  }, [])

  // Locked, a call, or another app: stop, and wait for a tap to carry on
  useEffect(() => {
    const onHide = () => { if (document.hidden) run.current?.pause() }
    document.addEventListener('visibilitychange', onHide)
    return () => document.removeEventListener('visibilitychange', onHide)
  }, [])

  const running = !!view && view.phase !== 'finished'
  useEffect(() => {
    if (!running || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let over = false
    navigator.wakeLock.request('screen').then(l => { if (over) void l.release(); else lock = l }, () => {})
    return () => { over = true; void lock?.release() }
  }, [running, view?.phase === 'paused']) // eslint-disable-line react-hooks/exhaustive-deps

  const download = useCallback(async () => {
    setProblem(null)
    setProgress(0)
    setSetup('downloading')
    try {
      await navigator.serviceWorker.ready
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>(resolve => {
          navigator.serviceWorker.addEventListener('controllerchange', () => resolve(), { once: true })
          setTimeout(resolve, 4000)
        })
      }
      const sw = (await navigator.serviceWorker.ready).active
      if (!sw) throw new Error('Close this page, open it again and retry.')
      await new Promise<void>((resolve, reject) => {
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = e => {
          if (e.data.type === 'progress') setProgress(Math.round((e.data.done / e.data.total) * 100))
          else if (e.data.type === 'done') resolve()
          else reject(new Error(e.data.message))
        }
        sw.postMessage({ type: 'prepare', files: DOWNLOADS.map(f => VOICE_FILES + f) }, [port2])
      })
      await navigator.storage?.persist?.().catch(() => false)
      // Starting it once keeps its last file, and proves it runs here
      worker.current = startWorker()
      await worker.current
      setSetup('ready')
    } catch (err) {
      worker.current = null
      setProblem(err instanceof Error ? err.message : String(err))
      setSetup('needed')
    }
  }, [])

  const keepRuns = useCallback((next: Run[]) => {
    setRuns(next)
    try { localStorage.setItem(SAVED, JSON.stringify(next.slice(0, 20))) } catch { /* full or private: this run still shows */ }
  }, [])

  const start = useCallback(async () => {
    setProblem(null)
    setStarting(true)
    try {
      // iPhone only allows sound started by the tap itself
      audio.current ??= new AudioContext()
      const resumed = audio.current.resume()
      worker.current ??= startWorker()
      const [w, voice] = await Promise.all([worker.current, loadVoice(VOICE_FILES), audio.current.audioWorklet.addModule(`${VOICE_FILES}mic.js`), resumed])
      const r = new VoiceRun(w, audio.current, voice, place, pace, setView, done => {
        keepRuns([done, ...savedRuns()])
        setOpen(0)
        setView(null)
        run.current = null
      })
      run.current = r
      r.camera.video = video.current
      setView(r.view)
      void r.start()
    } catch (err) {
      worker.current = null
      setProblem(err instanceof Error ? err.message : String(err))
    } finally {
      setStarting(false)
    }
  }, [place, pace, keepRuns])

  const tap = (t: Tap) => run.current?.tap(t)

  return (
    <div className="vt">
      <video ref={video} className="vt-camera" playsInline muted hidden={!running} />
      {running && view && (
        <Ask
          key={`${view.question?.id}`}
          view={view}
          short={pace === 'fast'}
          tap={tap}
          resume={() => { void audio.current?.resume(); void run.current?.start() }}
          lens={l => void run.current?.camera.useLens(l)}
          stop={() => { run.current?.end(); run.current = null; setView(null) }}
        />
      )}
      {!running && open !== null && runs[open] && (
        <Results run={runs[open]} close={() => setOpen(null)} change={r => keepRuns(runs.map((x, i) => (i === open ? r : x)))} />
      )}
      {!running && open === null && (
        <main className="vt-page">
          <h1>Offline voice test</h1>
          <p>It asks about one wet room, listens, and reads your answers back. It all runs on the phone. Nothing is sent to IRC, and photos aren’t kept.</p>
          {problem && <p className="vt-problem" role="alert">{problem}</p>}

          {setup !== 'ready' && (
            <section>
              <h2>1. Download once, on wifi</h2>
              {setup === 'downloading'
                ? <><progress max={100} value={progress} /><p>{progress < 100 ? `Downloading, ${progress}%` : 'Starting it up'}. Keep this page open.</p></>
                : <button className="vt-main" onClick={download} disabled={setup === 'checking'}>Download ({DOWNLOAD_MB} MB)</button>}
            </section>
          )}

          {setup === 'ready' && (
            <>
              <section>
                <h2>Where are you?</h2>
                <div className="vt-choices">
                  {PLACES.map(p => <button key={p} aria-pressed={p === place} onClick={() => setPlace(p)}>{p}</button>)}
                </div>
              </section>
              <section>
                <h2>How fast?</h2>
                <div className="vt-choices">
                  <button aria-pressed={pace === 'fast'} onClick={() => setPace('fast')}>Fast</button>
                  <button aria-pressed={pace === 'full'} onClick={() => setPace('full')}>Read everything back</button>
                </div>
                <p>{pace === 'fast'
                  ? 'Short questions. Answers show on the screen with a click, and it only reads one aloud when it isn’t sure. You check them all at the end.'
                  : 'Full questions, and every answer read aloud.'}</p>
              </section>
              <section>
                <button className="vt-main" onClick={start} disabled={starting}>{starting ? 'Getting ready' : 'Start'}</button>
                <p>Turn on flight mode first, and note your battery level. Use a real wet room or pretend. It takes about 5 minutes.</p>
              </section>
              <section>
                <h2>Things you can say</h2>
                <ul>
                  <li>Whole sentences are fine: “it’s about three point six metres”</li>
                  <li>“Three point six” or “three thousand six hundred”</li>
                  <li>“No, three point nine” when the last answer is wrong</li>
                  <li>“Say that again”, “go back”, “skip that”, “quiet mode”</li>
                </ul>
              </section>
            </>
          )}

          {runs.length > 0 && (
            <section>
              <h2>Past tests</h2>
              {runs.map((r, i) => {
                const s = score(r)
                return (
                  <button key={r.at} className="vt-row" onClick={() => setOpen(i)}>
                    <span>{r.place}, {r.pace === 'fast' ? 'fast' : 'read back'}<small>{new Date(r.at).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</small></span>
                    <b>{s.first} of {s.asked}</b>
                  </button>
                )
              })}
            </section>
          )}
          {setup === 'ready' && <button className="vt-link" onClick={download}>Update the test (needs signal)</button>}
        </main>
      )}
    </div>
  )
}

function Ask({ view, short, tap, lens, resume, stop }: { view: View; short: boolean; tap: (t: Tap) => void; lens: (l: Lens) => void; resume: () => void; stop: () => void }) {
  const [typed, setTyped] = useState('')
  const q = view.question
  const kind = q?.step === 'answer' ? q.kind : null
  const number = Number(typed.replace(',', '.'))
  const inRange = typed.trim() !== '' && Number.isFinite(number) && (!kind || kind.type === 'choice' || (kind.type === 'percent' ? number >= 0 && number <= 100 : number >= kind.min && number <= kind.max))
  const unit = kind?.type === 'metres' ? 'metres' : kind?.type === 'millimetres' ? 'mm' : '%'

  if (view.phase === 'paused') {
    return (
      <div className="vt-over vt-paused">
        <h1>Paused</h1>
        <p>Your answers so far are kept while this page stays open.</p>
        <button className="vt-main" onClick={resume}>Carry on</button>
        <button className="vt-link" onClick={stop}>Stop the test</button>
      </div>
    )
  }
  if (view.check) {
    return (
      <div className="vt-over vt-check">
        <h1>Check your answers</h1>
        <p>Tap any that are wrong to answer again.</p>
        <div>
          {view.check.map(c => (
            <button key={c.id} className="vt-row" onClick={() => tap({ type: 'fix', id: c.id })}><span>{c.label}</span><b>{c.text}</b></button>
          ))}
        </div>
        <button className="vt-main" onClick={() => tap({ type: 'done' })}>All correct</button>
      </div>
    )
  }
  return (
    <div className="vt-over">
      <header>
        <button onClick={stop}>Stop</button>
        <span>{view.step ? `${view.step} of ${view.steps}` : ''}</span>
        <button aria-pressed={view.quiet} onClick={() => tap({ type: 'quiet' })}>{view.quiet ? 'Voice on' : 'Go quiet'}</button>
      </header>
      {/* eslint-disable-next-line @next/next/no-img-element -- a photo just taken, not a file */}
      {view.photo && <img className="vt-photo" src={view.photo} alt="The photo just taken" />}
      <div className="vt-panel">
        {view.problem && <p className="vt-problem" role="alert">{view.problem}</p>}
        <p className={`vt-status vt-${view.phase}`} role="status"><i aria-hidden />{STATUS[view.phase]}{view.note ? `. ${view.note}` : ''}</p>
        {view.last && !view.answer && <p className="vt-last"><span>{view.last.label}</span><b>{view.last.text}</b></p>}
        {q && <h1>{short ? q.short ?? q.ask : q.ask}</h1>}
        {view.answer && <p className="vt-answer">{view.answer}</p>}
        {q?.step === 'photo' && view.lens && (
          <div className="vt-choices vt-lens" role="group" aria-label="Lens">
            <button aria-pressed={view.lens === 'wide'} aria-label="Wide, 0.5x" onClick={() => lens('wide')}>0.5x</button>
            <button aria-pressed={view.lens === 'normal'} aria-label="Normal, 1x" onClick={() => lens('normal')}>1x</button>
          </div>
        )}
        {q?.step === 'photo' && <button className="vt-shutter" aria-label="Take the photo" onClick={() => tap({ type: 'take' })} />}
        {kind?.type === 'choice' && (
          <div className="vt-choices">
            {kind.options.map(o => <button key={o.value} onClick={() => tap({ type: 'value', value: o.value })}>{o.label}</button>)}
          </div>
        )}
        {kind && kind.type !== 'choice' && (
          <form className="vt-type" onSubmit={e => { e.preventDefault(); if (inRange) { tap({ type: 'value', value: number }); setTyped('') } }}>
            <input inputMode="decimal" aria-label={`Answer in ${unit}`} placeholder="Or type it" value={typed} onChange={e => setTyped(e.target.value)} />
            <span>{unit}</span>
            <button disabled={!inRange}>Enter</button>
          </form>
        )}
        {q?.step === 'describe' && (view.quiet
          ? (
            <form className="vt-type" onSubmit={e => { e.preventDefault(); if (typed.trim()) tap({ type: 'text', text: typed.trim() }) }}>
              <textarea rows={3} aria-label="What you can see" value={typed} onChange={e => setTyped(e.target.value)} />
              <button disabled={!typed.trim()}>Done</button>
            </form>
          )
          : <button className="vt-main" onClick={() => tap({ type: 'done' })}>I’m finished</button>)}
        <footer>
          <button onClick={() => tap({ type: 'back' })}>Go back</button>
          <button onClick={() => tap({ type: 'repeat' })}>Say again</button>
          <button onClick={() => tap({ type: 'skip' })}>Skip</button>
        </footer>
      </div>
    </div>
  )
}

function Results({ run, close, change }: { run: Run; close: () => void; change: (r: Run) => void }) {
  const [sent, setSent] = useState<string | null>(null)
  const s = score(run)
  const send = async () => {
    const text = report(run, navigator.userAgent)
    try {
      if (navigator.share) await navigator.share({ text })
      else {
        await navigator.clipboard.writeText(text)
        setSent('Copied. Paste it into the chat.')
      }
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) setSent('That didn’t work. Take a screenshot instead.')
    }
  }
  return (
    <main className="vt-page">
      <button className="vt-link" onClick={close}>Back</button>
      <h1>{s.first} of {s.asked} spoken answers right first time</h1>
      <p>{run.place}, {run.pace === 'fast' ? 'fast' : 'everything read back'}. {s.tapped > 0 && `${s.tapped} tapped, not counted. `}{Math.floor(run.seconds / 60)} min {run.seconds % 60} s{s.ms === null ? '' : `, ${(s.ms / 1000).toFixed(1)} s to understand each answer`}.</p>
      <p>Check each answer. Tap <b>Wrong</b> on any that isn’t what you said.</p>
      <div className="vt-results">
        {run.results.map(r => {
          const q = QUESTIONS.find(x => x.id === r.id)
          const spoken = r.how === 'voice' && q?.step === 'answer'
          const said = r.heard.filter(h => !asCommand(h))
          return (
            <div key={r.id} className={r.wrong ? 'bad' : ''}>
              <div>
                <small>{q?.ask}</small>
                <b>{valueText(r)}</b>
                <small>{firstTime(r) ? 'Right first time' : [r.how === 'tapped' && 'Tapped', r.retries > 0 && `Asked again ${r.retries}x`, r.corrected && 'Corrected', r.caught && `Noticed at the ${r.caught}`].filter(Boolean).join(', ')}{said.length ? ` · sounded like “${said.join('”, “')}”` : ''}</small>
              </div>
              {spoken && <button aria-pressed={!!r.wrong} onClick={() => change({ ...run, results: run.results.map(x => (x.id === r.id ? { ...x, wrong: !x.wrong } : x)) })}>Wrong</button>}
            </div>
          )
        })}
      </div>
      {run.description && <section><h2>Your description, rough</h2><p>{run.description.text || 'Nothing heard'}</p></section>}
      <button className="vt-main" onClick={send}>Send the results</button>
      {sent && <p role="status">{sent}</p>}
    </main>
  )
}
