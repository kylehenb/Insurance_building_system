'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { processPhoto } from '@/app/field/[inspectionId]/photo-convert'
import { addRoom, answer, missing, newInspection, nextRooms, noPhoto, nowhereElse, photo, removeRoom, roomById, skip, type Inspection } from '@/lib/guided-inspection/checklist'
import { PRACTICE, type GuidedJob } from '@/lib/guided-inspection/job'
import { Ask } from './Ask'
import { AddRoom, Home, Leaving, RoomDone, RoomGaps, RoomList } from './Lists'
import { forget, listInspections, listPhotos, loadInspection, save, type SavedInspection, type SavedPhoto } from './store'

export type Screen =
  | { at: 'home' } | { at: 'add' } | { at: 'leaving' }
  | { at: 'ask'; room: string; item: string | null; part?: 'start' | 'end' }
  | { at: 'list'; room: string; part?: 'start' | 'end' }
  | { at: 'gaps'; room: string }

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
  const [screen, setScreen] = useState<Screen>({ at: 'home' })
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
  const change = useCallback((f: (i: Inspection) => Inspection) => commit(s => ({ ...s, inspection: f(s.inspection) })), [commit])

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

  const i = saved.inspection
  const room = 'room' in screen ? roomById(i, screen.room) : undefined
  const roomPhotos = room ? photos.filter(p => p.roomId === room.id) : []
  const home = () => setScreen({ at: 'home' })
  const add = async (name: string, place: 'room' | 'outside' = 'room') => {
    const id = newId()
    if (await change(x => addRoom(x, name, id, place))) setScreen({ at: 'ask', room: id, item: null })
  }

  const body = () => {
    if (screen.at === 'add') return <AddRoom suggested={nextRooms(i)} add={add} back={home} />
    if (screen.at === 'leaving') {
      return <Leaving inspection={i} job={saved.job} photos={photos} go={setScreen} nowhereElse={() => change(nowhereElse)} back={home} />
    }
    if (room && screen.at === 'gaps') {
      return <RoomGaps room={room} photos={roomPhotos.length} carryOn={() => setScreen({ at: 'ask', room: room.id, item: null })} leave={home} />
    }
    if (room && screen.at === 'list') {
      const back = () => setScreen(screen.part === 'end' ? { at: 'leaving' } : { at: 'home' })
      return (
        <RoomList
          room={room} part={screen.part} photos={roomPhotos} back={back}
          open={item => setScreen({ at: 'ask', room: room.id, item, part: screen.part })}
          remove={async () => { if (await commit(s => ({ ...s, inspection: removeRoom(s.inspection, room.id) }), { remove: roomPhotos.map(p => p.id) })) home() }}
          note={(p, note) => commit(s => s, { put: { ...p, note } })}
          deletePhoto={p => commit(s => ({ ...s, inspection: roomPhotos.some(x => x.item === p.item && x.id !== p.id) ? s.inspection : noPhoto(s.inspection, room.id, p.item) }), { remove: [p.id] })}
        />
      )
    }
    if (room && screen.at === 'ask') {
      const part = screen.part
      const leave = () => {
        if (part) setScreen(part === 'end' ? { at: 'leaving' } : { at: 'home' })
        else if (missing(room).length) setScreen({ at: 'gaps', room: room.id })
        else home()
      }
      return (
        <Ask
          key={`${room.id} ${part}`}
          room={room} at={part} start={screen.item} photos={roomPhotos} rooms={i.rooms.filter(r => r.place === 'room').map(r => r.name)}
          answer={(item, value) => change(x => answer(x, room.id, item, value))}
          skip={(item, reason) => change(x => skip(x, room.id, item, reason))}
          take={async (item, file) => {
            const { file: small, thumb } = await processPhoto(file, { thumb: true })
            const put: SavedPhoto = { id: newId(), inspectionId: saved.id, roomId: room.id, item, note: '', file: small, thumb, takenAt: Date.now() }
            return commit(s => ({ ...s, inspection: item === 'extra' ? s.inspection : photo(s.inspection, room.id, item) }), { put })
          }}
          list={() => setScreen({ at: 'list', room: room.id, part })}
          leave={leave}
          finished={<RoomDone room={room} part={part} photos={roomPhotos.length} next={part ? [] : nextRooms(i)} add={add} go={setScreen} />}
        />
      )
    }
    return (
      <Home
        saved={saved} photos={photos} offline={offline} go={setScreen}
        restart={saved.id === PRACTICE.id ? async () => { await forget(saved.id); window.location.reload() } : null}
      />
    )
  }

  return (
    <div className="gi">
      {problem && <p className="gi-problem gi-top" role="alert">{problem}</p>}
      {body()}
    </div>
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
