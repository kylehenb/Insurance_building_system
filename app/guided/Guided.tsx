'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { processPhoto } from '@/app/field/[inspectionId]/photo-convert'
import { answer, newInspection, noPhoto } from '@/lib/guided-inspection/checklist'
import type { LiveVoice } from '@/lib/guided-inspection/live-voices'
import { PRACTICE, type GuidedJob } from '@/lib/guided-inspection/job'
import { VOICE_FILES } from '@/lib/guided-voice/protocol'
import { OfflineCall } from './call'
import type { Call, Keep, View } from './core'
import { askLive, LiveCall, PASSCODE, VOICE } from './live-call'
import { CallScreen } from './CallScreen'
import { Notes } from './Notes'
import { forget, listInspections, listPhotos, loadInspection, save, type SavedInspection, type SavedPhoto } from './store'
import { useVoice, VOICE_MB } from './useVoice'

type Opening = 'opening' | 'choose' | 'open' | 'sign-in' | 'missing' | 'no-signal' | 'no-storage'
type Offline = 'getting' | 'ready' | 'new' | 'failed'

/** A full page load, which the kept copy can answer with no signal. The router can't. */
const openPage = (path: string) => { window.location.href = path }
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8)

async function fetchJob(id: string): Promise<GuidedJob | 'sign-in' | 'missing' | 'no-signal'> {
  try {
    const res = await fetch(`/api/guided/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10000) })
    // Signed out, the site sends every address to its sign-in page
    if (res.redirected || res.status === 401) return 'sign-in'
    if (res.status === 404) return 'missing'
    return res.ok ? ((await res.json()) as GuidedJob) : 'no-signal'
  } catch {
    return 'no-signal'
  }
}

/** Keeps the app on the phone, and quietly fetches a newer one for next time. */
async function keepOffline(): Promise<Offline> {
  try {
    if (!('serviceWorker' in navigator)) return 'failed'
    const reg = await navigator.serviceWorker.register('/guided-sw.js', { scope: '/guided', updateViaCache: 'none' })
    const sw = (await navigator.serviceWorker.ready).active ?? reg.active
    const result = await new Promise<string>(resolve => {
      const { port1, port2 } = new MessageChannel()
      port1.onmessage = e => resolve(e.data.result)
      sw?.postMessage({ type: 'prepare' }, [port2])
    })
    if (result === 'new') return 'new'
    if (result !== 'failed') return 'ready'
    return (await caches.match('/guided')) ? 'ready' : 'failed'
  } catch {
    return 'failed'
  }
}

export default function Guided() {
  const [opening, setOpening] = useState<Opening>('opening')
  const [offline, setOffline] = useState<Offline>('getting')
  const [saved, setSaved] = useState<SavedInspection | null>(null)
  const [others, setOthers] = useState<SavedInspection[]>([])
  const [photos, setPhotos] = useState<SavedPhoto[]>([])
  const [notes, setNotes] = useState(false)
  const [call, setCall] = useState<Call | null>(null)
  const [view, setView] = useState<View | null>(null)
  const voice = useVoice()
  const audio = useRef<AudioContext | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const now = useRef<SavedInspection | null>(null)
  const queue = useRef<Promise<unknown>>(Promise.resolve())

  const show = useCallback((s: SavedInspection, p?: SavedPhoto[]) => {
    now.current = s
    setSaved(s)
    if (p) setPhotos(p)
  }, [])

  // One change at a time, and nothing counts until the phone has saved it
  const commit = useCallback((change: (i: SavedInspection) => SavedInspection, part: { put?: SavedPhoto; remove?: string[] } = {}): Promise<boolean> => {
    const job = queue.current.then(async () => {
      if (!now.current) return false
      const next = { ...change(now.current), savedAt: new Date().toISOString() }
      try {
        await save(next, part)
      } catch (err) {
        setProblem(err instanceof Error && err.name === 'QuotaExceededError'
          ? 'The phone is full, so that wasn’t saved. Free up some space, then do it again.'
          : 'The phone didn’t save that. Do it again.')
        return false
      }
      setProblem(null)
      show(next)
      if (part.put || part.remove) setPhotos(p => [...p.filter(x => !part.remove?.includes(x.id) && x.id !== part.put?.id), ...(part.put ? [part.put] : [])].sort((a, b) => a.takenAt - b.takenAt))
      return true
    })
    queue.current = job
    return job
  }, [show])

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('job')
    const open = async () => {
      if (!id) {
        setOthers((await listInspections()).sort((a, b) => b.savedAt.localeCompare(a.savedAt)))
        setOpening('choose')
        return
      }
      const kept = await loadInspection(id)
      if (kept) {
        show(kept, await listPhotos(id))
        setOpening('open')
        if (id === PRACTICE.id) return
        // The job's details may have changed since
        const job = await fetchJob(id)
        if (typeof job === 'object') await commit(s => ({ ...s, job }))
        return
      }
      const job = id === PRACTICE.id ? PRACTICE : await fetchJob(id)
      if (typeof job === 'string') return setOpening(job)
      const at = new Date().toISOString()
      const fresh = { id, job, inspection: newInspection(), startedAt: at, savedAt: at }
      await save(fresh)
      show(fresh, [])
      setOpening('open')
    }
    open().catch(() => setOpening('no-storage'))
    void navigator.storage?.persist?.().catch(() => false)
    void keepOffline().then(setOffline)

    // The same job open twice: carry on from whatever was saved last
    const onShow = () => {
      if (document.hidden || !now.current) return
      queue.current = queue.current.then(async () => {
        const s = await loadInspection(now.current!.id)
        if (s && s.savedAt > now.current!.savedAt) show(s, await listPhotos(s.id))
      }).catch(() => {})
    }
    document.addEventListener('visibilitychange', onShow)
    return () => document.removeEventListener('visibilitychange', onShow)
  }, [commit, show])

  if (opening !== 'open' || !saved) {
    return <div className="gi"><Front opening={opening} offline={offline} others={others} /></div>
  }

  const start = async (passcode?: string) => {
    const ready = voice.loaded.current
    if (!ready && !passcode) return
    // Inside the tap, or the phone won't let it talk
    audio.current ??= new AudioContext()
    void audio.current.resume()
    await audio.current.audioWorklet.addModule(`${VOICE_FILES}mic.js`)
    const keep: Keep = async (latest, taken) => {
      if (!taken) return commit(s => ({ ...s, ...latest() }))
      const { file, thumb } = await processPhoto(taken.file, { thumb: true })
      const put: SavedPhoto = { id: newId(), inspectionId: saved.id, roomId: taken.room, item: taken.item, note: taken.note ?? '', file, thumb, takenAt: Date.now() }
      return commit(s => ({ ...s, ...latest() }), { put })
    }
    const next = passcode
      ? new LiveCall(passcode, audio.current, saved.inspection, saved.place, setView, keep)
      : new OfflineCall(ready!.worker, audio.current, ready!.voice, saved.inspection, saved.place, setView, keep)
    setView(next.view)
    setCall(next)
  }

  if (call && view) {
    const end = () => { call.end(); setCall(null); setView(null); if (view.over) setNotes(true) }
    return <div className="gi"><CallScreen call={call} view={view} title={saved.job.address ?? saved.job.number ?? 'Inspection'} saveProblem={problem} end={end} /></div>
  }
  return (
    <div className="gi">
      {problem && <p className="gi-problem gi-top" role="alert">{problem}</p>}
      {notes
        ? (
          <Notes
            inspection={saved.inspection} job={saved.job} photos={photos} back={() => setNotes(false)}
            put={(room, item, value) => void commit(s => ({ ...s, inspection: answer(s.inspection, room, item, value) }))}
            note={(p, note) => void commit(s => s, { put: { ...p, note } })}
            deletePhoto={p => commit(s => ({ ...s, inspection: photos.some(x => x.roomId === p.roomId && x.item === p.item && x.id !== p.id) ? s.inspection : noPhoto(s.inspection, p.roomId, p.item) }), { remove: [p.id] })}
          />
        )
        : (
          <JobPage
            saved={saved} photos={photos.length} offline={offline} voice={voice} start={start} notes={() => setNotes(true)}
            restart={saved.id === PRACTICE.id ? async () => { await forget(saved.id); window.location.reload() } : null}
          />
        )}
    </div>
  )
}

function JobPage({ saved, photos, offline, voice, start, notes, restart }: {
  saved: SavedInspection; photos: number; offline: Offline; voice: ReturnType<typeof useVoice>; start: (passcode?: string) => Promise<void>; notes: () => void; restart: (() => void) | null
}) {
  const { job, inspection: i } = saved
  const [sure, setSure] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const failed = () => setProblem('The call wouldn’t start. Close this page and open it again.')
  const live = saved.id === PRACTICE.id
  const begun = i.rooms.length > 0 || photos > 0
  const rooms = i.rooms.map(r => r.name).join(', ')
  return (
    <main className="gi-page gj">
      <div>
        <h1>{job.address ?? job.number}</h1>
        <p>{[job.number, job.insured, job.insurer, job.lossType].filter(Boolean).join(' · ')}</p>
        {job.description && <details className="gi-claim"><summary>What was claimed</summary><p>{job.description}</p></details>}
        {begun && <p>So far: {[rooms, `${photos} photo${photos === 1 ? '' : 's'}`].filter(Boolean).join(', ')}.</p>}
        {begun && <button onClick={notes}>Finish the notes</button>}
      </div>
      <div>
        {(voice.problem ?? problem) && <p className="gi-problem" role="alert">{voice.problem ?? problem}</p>}
        {live && <LiveStart begun={begun} start={code => void start(code).catch(failed)} />}
        {live && <h2 className="gj-or">With no signal</h2>}
        {voice.state === 'needed' && <><p>The voice needs to be on this phone first, so the call works with no signal. Do it once, on wifi.</p><button className={live ? 'gj-second' : 'gi-main'} onClick={voice.get}>Get the voice ({VOICE_MB} MB)</button></>}
        {voice.state === 'getting' && <button className="gi-main" disabled>Getting the voice, {Math.round(voice.progress * 100)}%</button>}
        {(voice.state === 'checking' || voice.state === 'starting') && <button className="gi-main" disabled>Getting ready</button>}
        {voice.state === 'ready' && <button className={live ? 'gj-second' : 'gi-main gj-call'} onClick={() => void start().catch(failed)}>{live ? 'Use the offline version' : begun ? 'Carry on the call' : 'Start the call'}</button>}
        <p className="gi-small" role="status">
          {offline === 'getting' && 'Saving the app for use with no signal. '}
          {offline === 'failed' && 'The app isn’t saved for use with no signal yet. Reopen it with signal. '}
          {(offline === 'ready' || offline === 'new') && voice.state === 'ready' && 'Works with no signal. '}
          Answers and photos stay on this phone for now.{live ? ' On a live call, Google receives the sound and picture.' : ' No sound is recorded.'}
        </p>
        {restart && begun && (sure
          ? <div className="gi-choices"><button className="gi-danger" onClick={restart}>Delete it and start again</button><button onClick={() => setSure(false)}>Keep it</button></div>
          : <button className="gi-plain" onClick={() => setSure(true)}>Start the practice again</button>)}
      </div>
    </main>
  )
}

const savedPasscode = () => { try { return localStorage.getItem(PASSCODE) } catch { return null } }

/** The live AI, while it's a trial: the practice job, with a passcode asked for once. */
function LiveStart({ begun, start }: { begun: boolean; start: (passcode: string) => void }) {
  const [asking, setAsking] = useState(false)
  const [typed, setTyped] = useState('')
  const go = () => {
    // The kept one is checked as the call connects
    const code = savedPasscode()
    if (code) start(code)
    else setAsking(true)
  }
  if (!asking) return <><button className="gi-main gj-call" onClick={go}>{begun ? 'Carry on the live call' : 'Start the live call'}</button><Voices /></>
  return (
    <form className="gi-type" onSubmit={e => {
      e.preventDefault()
      const code = typed.trim()
      if (!code) return
      try { localStorage.setItem(PASSCODE, code) } catch { /* asked for again next time */ }
      start(code)
    }}>
      <input autoFocus aria-label="Passcode" placeholder="Passcode" autoCapitalize="none" autoCorrect="off" autoComplete="off" value={typed} onChange={e => setTyped(e.target.value)} />
      <button className="gi-enter" disabled={!typed.trim()}>Start</button>
    </form>
  )
}

/** Google's Australian voices, once the passcode is known. The first is used until one is picked. */
function Voices() {
  const [list, setList] = useState<LiveVoice[] | null>(null)
  const [chosen, setChosen] = useState(() => { try { return localStorage.getItem(VOICE) ?? '' } catch { return '' } })
  const [state, setState] = useState<'closed' | 'getting' | 'failed'>('closed')
  const passcode = savedPasscode()
  if (!passcode) return null
  const get = async () => {
    setState('getting')
    const got = await askLive({ action: 'voices', passcode }).then(r => (r.ok ? r.json() : null), () => null) as { voices?: LiveVoice[] } | null
    if (got?.voices?.length) setList(got.voices)
    else setState('failed')
  }
  if (!list) return <button className="gi-plain" disabled={state === 'getting'} onClick={get}>{state === 'getting' ? 'Getting the voices' : state === 'failed' ? 'The voices didn’t load. Try again' : 'Change its voice'}</button>
  const group = (male: boolean) => list.filter(v => v.male === male).map(v => <option key={v.id} value={v.id}>{v.name}{v.about ? `: ${v.about}` : ''}</option>)
  const about = list.find(v => v.id === chosen)?.about
  return (
    <label className="gj-voice">Its voice
      <select value={chosen || list[0].id} onChange={e => { setChosen(e.target.value); try { localStorage.setItem(VOICE, e.target.value) } catch { /* used until the page closes */ } }}>
        <optgroup label="Men">{group(true)}</optgroup>
        <optgroup label="Women and others">{group(false)}</optgroup>
      </select>
      {about && <small>{about}</small>}
    </label>
  )
}

const FRONT: Record<Exclude<Opening, 'open' | 'choose'>, { title: string; text: string }> = {
  opening: { title: 'Opening', text: '' },
  'sign-in': { title: 'Sign in first', text: 'Sign in to IRC on this phone, then open the inspection link again.' },
  missing: { title: 'Inspection not found', text: 'It may have been deleted, or it belongs to another company.' },
  'no-signal': { title: 'No signal', text: 'This job hasn’t been opened on this phone yet. Open the link once where there’s signal. After that it works without.' },
  'no-storage': { title: 'This phone won’t save', text: 'Private browsing or full storage stops the inspection being kept. Open the link in a normal Safari tab, or free up some space.' },
}

function Front({ opening, offline, others }: { opening: Opening; offline: Offline; others: SavedInspection[] }) {
  if (opening === 'opening') return <main className="gi-page"><p role="status">Opening</p></main>
  if (opening === 'choose' || opening === 'open') {
    return (
      <main className="gi-page">
        <h1>Inspections on this phone</h1>
        {others.filter(o => o.id !== PRACTICE.id).map(o => (
          <button key={o.id} className="gi-row" onClick={() => openPage(`/guided?job=${encodeURIComponent(o.id)}`)}>
            <span>{o.job.address ?? 'No address'}<small>{o.job.number}</small></span><i aria-hidden>›</i>
          </button>
        ))}
        <button className="gi-row" onClick={() => openPage('/guided?job=practice')}><span>Practice inspection<small>A made-up job. Nothing goes to IRC.</small></span><i aria-hidden>›</i></button>
        <p className="gi-small">Open a real job from its own link.{offline === 'ready' ? ' The app is saved and works with no signal.' : ''}</p>
      </main>
    )
  }
  const { title, text } = FRONT[opening]
  return (
    <main className="gi-page">
      <h1>{title}</h1>
      <p>{text}</p>
      {opening === 'sign-in' && <button className="gi-main" onClick={() => openPage('/login')}>Sign in</button>}
      {opening === 'no-signal' && <button className="gi-main" onClick={() => window.location.reload()}>Try again</button>}
      <button className="gi-plain" onClick={() => openPage('/guided')}>Inspections on this phone</button>
    </main>
  )
}
