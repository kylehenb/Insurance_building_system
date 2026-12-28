'use client'

import { useState, type ReactNode } from 'react'
import { isDone, itemsFor, missing, valueOf, type Item, type Room, type Value } from '@/lib/guided-inspection/checklist'
import { EXTRA_PHOTO, showValue } from '@/lib/guided-inspection/items'
import { Answer, roomNames } from './Answer'
import { Thumb } from './Thumb'
import type { SavedPhoto } from './store'
import { useCamera } from './useCamera'

const REASONS = ['Can’t get to it', 'Not safe', 'Asked not to', 'Not here']

/** One question at a time over the camera. Used for each room and for the whole job. */
export function Ask({ room, at, start, rooms, photos, answer, take, skip, list, leave, finished }: {
  room: Room
  /** For the whole job: before the rooms, or before leaving. */
  at?: 'start' | 'end'
  /** Open on this item. */
  start: string | null
  rooms: string[]
  photos: SavedPhoto[]
  /** These say whether it was saved. If not, the question stays up. */
  answer: (item: string, value: Value) => Promise<boolean>
  take: (item: string, file: File) => Promise<boolean>
  skip: (item: string, reason: string) => Promise<boolean>
  list: () => void
  leave: () => void
  /** Shown when nothing is left. */
  finished: ReactNode
}) {
  const { video, state: camera, lens, take: snap, switchLens } = useCamera()
  const [focus, setFocus] = useState<string | null>(start)
  const [before, setBefore] = useState<string[]>([])
  const [skipping, setSkipping] = useState(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  const here = (i: Item) => !at || i.at === at
  const items = itemsFor(room).filter(here)
  const left = missing(room).filter(here)
  const item = focus === 'extra' ? EXTRA_PHOTO : items.find(i => i.id === focus) ?? left[0] ?? null
  const taken = item?.kind === 'photo' ? photos.filter(p => p.item === item.id) : []
  const last = items.find(i => i.id === before.at(-1))
  const lastPhoto = last && photos.findLast(p => p.item === last.id)

  const move = (to: string | null) => { setFocus(to); setSkipping(false); setNote(null) }
  const after = (id: string) => { setBefore(b => [...b.filter(x => x !== id), id]); move(null) }

  const store = async (work: () => Promise<boolean>) => {
    setBusy(true)
    try { return await work() } finally { setBusy(false) }
  }
  const photo = async (get: () => Promise<File | null>) => {
    if (!item || busy) return
    const ok = await store(async () => {
      const file = await get()
      if (!file) { setNote('The camera isn’t ready. Try again.'); return false }
      return take(item.id, file)
    })
    if (!ok) return
    setNote(null)
    if ((item.kind === 'photo' && item.several) || focus === item.id) setFocus(item.id)
    else after(item.id)
  }

  return (
    <div className="gi-over">
      <video ref={video} className="gi-camera" playsInline muted hidden={camera !== 'on'} />
      <header>
        <button onClick={leave}>{at ? 'Back' : 'Leave room'}</button>
        <h2>{room.name}</h2>
        <button onClick={list}>List{left.length ? ` (${left.length})` : ''}</button>
      </header>
      <div className="gi-panel">
        {last && item?.id !== last.id && (
          <button className="gi-last" onClick={() => move(last.id)}>
            <span>{last.short}</span>
            {last.kind === 'photo'
              ? lastPhoto ? <Thumb photo={lastPhoto} /> : <b>Skipped</b>
              : <b>{valueOf(room, last) !== undefined ? showValue(last, valueOf(room, last)!) : 'Skipped'}</b>}
          </button>
        )}
        {!item && finished}
        {item && (
          <section key={item.id} aria-live="polite">
            {item.onScreenOnly && <p className="gi-private">Only on the screen, never read aloud</p>}
            <h1>{item.ask}</h1>
            {item.help && <p className="gi-help">{item.help}</p>}
            {note && <p className="gi-problem" role="alert">{note}</p>}
            {skipping ? (
              <>
                <p>Why can’t it be done?</p>
                <div className="gi-choices">
                  {REASONS.map(r => <button key={r} disabled={busy} onClick={async () => { if (await store(() => skip(item.id, r))) after(item.id) }}>{r}</button>)}
                </div>
                <button className="gi-plain" onClick={() => setSkipping(false)}>Don’t skip it</button>
              </>
            ) : item.kind === 'photo' ? (
              <>
                {taken.length > 0 && <div className="gi-strip">{taken.map(p => <Thumb key={p.id} photo={p} />)}</div>}
                {camera === 'on' && (
                  <div className="gi-shoot">
                    <div className="gi-lens" role="group" aria-label="Lens">
                      {lens && <>
                        <button aria-pressed={lens === 'wide'} aria-label="Wide, 0.5x" onClick={() => switchLens('wide')}>0.5x</button>
                        <button aria-pressed={lens === 'normal'} aria-label="Normal, 1x" onClick={() => switchLens('normal')}>1x</button>
                      </>}
                    </div>
                    <button className="gi-shutter" aria-label="Take the photo" disabled={busy} onClick={() => void photo(snap)} />
                    <div className="gi-next">{taken.length > 0 && <button className="gi-enter" onClick={() => after(item.id)}>Done</button>}</div>
                  </div>
                )}
                {camera === 'starting' && <p>Starting the camera</p>}
                {camera === 'blocked' && <p>The camera is blocked for this site. Use the phone’s own camera instead, or allow it in the phone’s settings.</p>}
                <label className={camera === 'blocked' ? 'gi-main gi-file' : 'gi-plain gi-file'}>
                  Use the phone’s camera
                  <input type="file" accept="image/*" capture="environment" disabled={busy} onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void photo(async () => f) }} />
                </label>
                {camera !== 'on' && taken.length > 0 && <button className="gi-main" onClick={() => after(item.id)}>Done</button>}
              </>
            ) : (
              <Answer item={item} value={valueOf(room, item)} rooms={roomNames(rooms, room.name)} done={v => { if (!busy) void store(() => answer(item.id, v)).then(ok => { if (ok) after(item.id) }) }} />
            )}
          </section>
        )}
        <footer>
          <button disabled={!before.length && !focus} onClick={() => {
            const at = item ? before.indexOf(item.id) : -1
            const to = at > 0 ? before[at - 1] : at === 0 ? null : before.at(-1) ?? null
            move(to)
          }}>Go back</button>
          {focus !== 'extra' && <button onClick={() => move('extra')}>Extra photo</button>}
          {focus === 'extra'
            ? <button onClick={() => move(null)}>Carry on</button>
            : item && !isDone(room, item) && !skipping
              ? <button onClick={() => setSkipping(true)}>Skip</button>
              : focus && item && <button onClick={() => move(null)}>Carry on</button>}
        </footer>
      </div>
    </div>
  )
}
