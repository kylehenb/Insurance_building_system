'use client'

import { useState } from 'react'
import { beforeLeaving, isDone, itemsFor, missing, nextRooms, reportsFor, valueOf, written, type Inspection, type Item, type Room } from '@/lib/guided-inspection/checklist'
import { COMMON_ROOMS, OUTSIDE_PLACES, showValue } from '@/lib/guided-inspection/items'
import type { GuidedJob } from '@/lib/guided-inspection/job'
import type { Screen } from './Guided'
import type { SavedInspection, SavedPhoto } from './store'
import { Thumb } from './Thumb'

type Go = (s: Screen) => void
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
const leftText = (n: number) => (n ? `${n} left` : 'Done')
const part = (room: Room, at?: 'start' | 'end') => (i: Item) => room.place !== 'job' || i.at === at

export function Home({ saved, photos, offline, go, restart }: { saved: SavedInspection; photos: SavedPhoto[]; offline: string; go: Go; restart: (() => void) | null }) {
  const { job, inspection: i } = saved
  const [sure, setSure] = useState(false)
  const start = missing(i.job).filter(x => x.at === 'start').length
  const count = (id: string) => photos.filter(p => p.roomId === id).length
  return (
    <main className="gi-page">
      <h1>{job.address ?? job.number}</h1>
      <p>{[job.number, job.insured, job.insurer, job.lossType].filter(Boolean).join(' · ')}</p>
      {job.description && <details className="gi-claim"><summary>What was claimed</summary><p>{job.description}</p></details>}

      <section>
        <button className={`gi-row${start && !i.rooms.length ? ' gi-first' : ''}`} onClick={() => go(start ? { at: 'ask', room: i.job.id, item: null, part: 'start' } : { at: 'list', room: i.job.id, part: 'start' })}>
          <span>Before you go in<small>Safety, front photo, who’s there, what happened</small></span><b data-done={!start}>{leftText(start)}</b>
        </button>
      </section>

      <section>
        <h2>Rooms</h2>
        {i.rooms.map(r => {
          const n = missing(r).length
          return (
            <button key={r.id} className="gi-row" onClick={() => go(n ? { at: 'ask', room: r.id, item: null } : { at: 'list', room: r.id })}>
              <span>{r.name}<small>{[r.condition === 'dry' && 'Checked, dry', plural(count(r.id), 'photo')].filter(Boolean).join(' · ')}</small></span><b data-done={!n}>{leftText(n)}</b>
            </button>
          )
        })}
        {!i.rooms.length && <p>None yet. Add each one as you get to it.</p>}
        <button className={start && !i.rooms.length ? '' : 'gi-main'} onClick={() => go({ at: 'add' })}>Add a room</button>
      </section>

      <section>
        <button className="gi-row" onClick={() => go({ at: 'leaving' })}><span>Before you leave<small>What’s been missed, and the last few questions</small></span><i aria-hidden>›</i></button>
      </section>

      <p className="gi-small" role="status">
        {offline === 'ready' && 'Works with no signal. '}
        {offline === 'getting' && 'Saving the app for use with no signal. '}
        {offline === 'failed' && 'The app isn’t saved for use with no signal yet. Keep this page open, or reopen it with signal. '}
        {offline === 'new' && 'Works with no signal. A newer version opens next time. '}
        Answers and photos are saved on this phone only for now.
      </p>
      {restart && (sure
        ? <div className="gi-choices"><button className="gi-danger" onClick={restart}>Delete it and start again</button><button onClick={() => setSure(false)}>Keep it</button></div>
        : <button className="gi-plain" onClick={() => setSure(true)}>Start the practice again</button>)}
    </main>
  )
}

export function AddRoom({ suggested, add, back }: { suggested: string[]; add: (name: string, place?: 'room' | 'outside') => void; back: () => void }) {
  const [typed, setTyped] = useState('')
  return (
    <main className="gi-page">
      <button className="gi-plain" onClick={back}>Back</button>
      <h1>Which room?</h1>
      {suggested.length > 0 && <><h2>Next door</h2><div className="gi-choices">{suggested.map(r => <button key={r} onClick={() => add(r)}>{r}</button>)}</div></>}
      <h2>Inside</h2>
      <div className="gi-choices">{COMMON_ROOMS.filter(r => !suggested.includes(r)).map(r => <button key={r} onClick={() => add(r)}>{r}</button>)}</div>
      <h2>Outside</h2>
      <div className="gi-choices">{OUTSIDE_PLACES.map(r => <button key={r} onClick={() => add(r, 'outside')}>{r}</button>)}</div>
      <h2>Something else</h2>
      <form className="gi-type" onSubmit={e => { e.preventDefault(); if (typed.trim()) add(typed) }}>
        <input aria-label="Room name" placeholder="Such as Bedroom 2" value={typed} onChange={e => setTyped(e.target.value)} />
        <button className="gi-enter" disabled={!typed.trim()}>Add</button>
      </form>
    </main>
  )
}

/** Over the camera, when a room has nothing left. */
export function RoomDone({ room, part: at, photos, next, add, go }: { room: Room; part?: 'start' | 'end'; photos: number; next: string[]; add: (name: string) => void; go: Go }) {
  if (at) return (
    <section>
      <h1>{at === 'start' ? 'Ready to go in' : 'That’s the last question'}</h1>
      <button className="gi-main" onClick={() => go(at === 'start' ? { at: 'add' } : { at: 'leaving' })}>{at === 'start' ? 'Add the first room' : 'See what’s left'}</button>
    </section>
  )
  return (
    <section>
      <h1>{room.name} is done</h1>
      <p>{plural(photos, 'photo')}. {room.condition === 'affected' ? 'Take more of anything that’s hard to explain in words.' : ''}</p>
      {next.length > 0 && <><p>Next door:</p><div className="gi-choices">{next.map(r => <button key={r} onClick={() => add(r)}>{r}</button>)}</div></>}
      <button className="gi-main" onClick={() => go({ at: 'add' })}>Next room</button>
      <button className="gi-plain" onClick={() => go({ at: 'home' })}>All rooms</button>
    </section>
  )
}

export function RoomGaps({ room, photos, carryOn, leave }: { room: Room; photos: number; carryOn: () => void; leave: () => void }) {
  return (
    <main className="gi-page">
      <h1>{room.name} isn’t finished</h1>
      <p>{plural(photos, 'photo')} so far. Still to do:</p>
      <ul>{missing(room).map(i => <li key={i.id}>{i.short}</li>)}</ul>
      <button className="gi-main" onClick={carryOn}>Finish it now</button>
      <button onClick={leave}>Come back later</button>
    </main>
  )
}

export function RoomList({ room, part: at, photos, back, open, remove, note, deletePhoto }: {
  room: Room; part?: 'start' | 'end'; photos: SavedPhoto[]; back: () => void; open: (item: string | null) => void
  remove: () => void; note: (p: SavedPhoto, note: string) => void; deletePhoto: (p: SavedPhoto) => Promise<boolean>
}) {
  const [viewing, setViewing] = useState<string | null>(null)
  const [sure, setSure] = useState(false)
  const items = itemsFor(room).filter(part(room, at))
  const left = missing(room).filter(part(room, at))
  const shown = photos.find(p => p.id === viewing)
  const title = (p: SavedPhoto) => p.note || (items.find(i => i.id === p.item)?.short ?? 'Extra photo')

  if (shown) return <PhotoView key={shown.id} photo={shown} title={title(shown)} back={() => setViewing(null)} note={n => note(shown, n)} remove={async () => { if (await deletePhoto(shown)) setViewing(null) }} />
  return (
    <main className="gi-page">
      <button className="gi-plain" onClick={back}>Back</button>
      <h1>{room.name}</h1>
      {left.length > 0 && <button className="gi-main" onClick={() => open(null)}>Carry on, {left.length} left</button>}
      <div className="gi-items">
        {items.map(i => {
          const v = valueOf(room, i)
          const n = photos.filter(p => p.item === i.id).length
          const skipped = room.skipped[i.id]
          return (
            <button key={i.id} className="gi-row" onClick={() => open(i.id)}>
              <span>{i.short}</span>
              <b data-done={isDone(room, i)}>{skipped ? `Skipped: ${skipped.toLowerCase()}` : i.kind === 'photo' ? (n ? plural(n, 'photo') : 'To do') : v === undefined ? 'To do' : showValue(i, v)}</b>
            </button>
          )
        })}
      </div>
      <h2>Photos</h2>
      <div className="gi-grid">
        {photos.map(p => <button key={p.id} onClick={() => setViewing(p.id)}><Thumb photo={p} /><small>{title(p)}</small></button>)}
      </div>
      <button onClick={() => open('extra')}>Extra photo</button>
      {room.place !== 'job' && (sure
        ? <div className="gi-choices gi-remove"><button className="gi-danger" onClick={remove}>Delete {room.name}{photos.length ? ` and ${plural(photos.length, 'photo')}` : ''}</button><button onClick={() => setSure(false)}>Keep it</button></div>
        : <p><button className="gi-plain" onClick={() => setSure(true)}>Added by mistake? Delete this room</button></p>)}
    </main>
  )
}

function PhotoView({ photo, title, back, note, remove }: { photo: SavedPhoto; title: string; back: () => void; note: (n: string) => void; remove: () => void }) {
  const [typed, setTyped] = useState(photo.note)
  const [sure, setSure] = useState(false)
  return (
    <main className="gi-page">
      <button className="gi-plain" onClick={() => { if (typed.trim() !== photo.note) note(typed.trim()); back() }}>Back</button>
      <h1>{title}</h1>
      <Thumb photo={photo} full />
      <div className="gi-type"><input aria-label="What it shows" placeholder="What it shows" value={typed} onChange={e => setTyped(e.target.value)} /></div>
      {sure
        ? <div className="gi-choices"><button className="gi-danger" onClick={remove}>Delete this photo</button><button onClick={() => setSure(false)}>Keep it</button></div>
        : <button className="gi-plain" onClick={() => setSure(true)}>Delete this photo</button>}
    </main>
  )
}

export function Leaving({ inspection: i, job, photos, go, nowhereElse, back }: { inspection: Inspection; job: GuidedJob; photos: SavedPhoto[]; go: Go; nowhereElse: () => void; back: () => void }) {
  const [sent, setSent] = useState<string | null>(null)
  const b = beforeLeaving(i)
  const reports = reportsFor(i)
  const start = b.job.filter(x => x.at === 'start').length
  const end = b.job.filter(x => x.at === 'end').length
  const doors = nextRooms(i)
  const share = async () => {
    const text = written(i, [job.number, job.address].filter(Boolean).join(', '), id => photos.filter(p => p.roomId === id).length)
    try {
      if (navigator.share) await navigator.share({ text })
      else { await navigator.clipboard.writeText(text); setSent('Copied.') }
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) setSent('That didn’t work. Try again.')
    }
  }
  return (
    <main className="gi-page">
      <button className="gi-plain" onClick={back}>Back</button>
      <h1>{b.ready ? 'Everything is recorded' : 'Before you leave'}</h1>
      <p>{plural(i.rooms.length, 'room')}, {plural(photos.length, 'photo')}.</p>
      {start > 0 && <button className="gi-row" onClick={() => go({ at: 'ask', room: i.job.id, item: null, part: 'start' })}><span>Before you go in</span><b>{leftText(start)}</b></button>}
      {b.gaps.map(({ room, items }) => (
        <button key={room.id} className="gi-row" onClick={() => go({ at: 'ask', room: room.id, item: null })}>
          <span>{room.name}<small>{items.slice(0, 4).map(x => x.short).join(', ')}{items.length > 4 ? ` and ${items.length - 4} more` : ''}</small></span><b>{leftText(items.length)}</b>
        </button>
      ))}
      <button className="gi-row" onClick={() => go(end ? { at: 'ask', room: i.job.id, item: null, part: 'end' } : { at: 'list', room: i.job.id, part: 'end' })}>
        <span>Last questions<small>Where the water came from, reports, your view of the cause</small></span><b data-done={!end}>{leftText(end)}</b>
      </button>
      {b.askAnywhereElse && (
        <section>
          <h2>{i.rooms.length ? 'Did the water go anywhere else?' : 'No rooms yet'}</h2>
          {doors.length > 0 && <p>You said there are doorways to: {doors.join(', ')}.</p>}
          <div className="gi-choices">
            <button onClick={() => go({ at: 'add' })}>{i.rooms.length ? 'Yes, add a room' : 'Add a room'}</button>
            {i.rooms.length > 0 && <button onClick={nowhereElse}>No, that’s all</button>}
          </div>
        </section>
      )}
      {reports.length > 0 && (
        <section>
          <h2>Reports to arrange</h2>
          <ul>{reports.map(r => <li key={r.report}><b>{r.report[0].toUpperCase() + r.report.slice(1)}.</b> {r.why}.</li>)}</ul>
        </section>
      )}
      <section>
        <p>It’s all on this phone. Sending it to IRC isn’t built yet, so don’t rely on it for a real job.</p>
        <button onClick={share}>Share a written copy</button>
        {sent && <p role="status">{sent}</p>}
      </section>
    </main>
  )
}
