'use client'

import { useState } from 'react'
import { itemsFor, missing, reportsFor, valueOf, written, type Inspection, type Item, type Room, type Value } from '@/lib/guided-inspection/checklist'
import { showValue } from '@/lib/guided-inspection/items'
import type { GuidedJob } from '@/lib/guided-inspection/job'
import { Answer, roomNames } from './Answer'
import type { SavedPhoto } from './store'
import { Thumb } from './Thumb'

type Put = (room: string, item: string, value: Value) => void
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`
const answers = (items: Item[]) => items.filter((i): i is Item & { kind: 'answer' } => i.kind === 'answer')

/** After the call, in the car: what shouldn't be said in front of the
 * insured, then everything that was taken down, to put right by hand. */
export function Notes({ inspection: i, job, photos, put, note, deletePhoto, back }: {
  inspection: Inspection; job: GuidedJob; photos: SavedPhoto[]; put: Put
  note: (p: SavedPhoto, note: string) => void; deletePhoto: (p: SavedPhoto) => Promise<boolean>; back: () => void
}) {
  const [viewing, setViewing] = useState<string | null>(null)
  const [sent, setSent] = useState<string | null>(null)
  const shown = photos.find(p => p.id === viewing)
  const reports = reportsFor(i)
  const share = async () => {
    const text = written(i, [job.number, job.address].filter(Boolean).join(', '), id => photos.filter(p => p.roomId === id).length)
    try {
      if (navigator.share) await navigator.share({ text })
      else { await navigator.clipboard.writeText(text); setSent('Copied.') }
    } catch (err) {
      if (!(err instanceof Error && err.name === 'AbortError')) setSent('That didn’t work. Try again.')
    }
  }
  const title = (p: SavedPhoto) => {
    const room = p.roomId === i.job.id ? i.job : i.rooms.find(r => r.id === p.roomId)
    return p.note || (p.item === 'plumbing' ? 'Plumber’s work' : room && itemsFor(room).find(x => x.id === p.item)?.short) || 'Extra photo'
  }
  if (shown) return <PhotoView key={shown.id} photo={shown} title={title(shown)} back={() => setViewing(null)} note={n => note(shown, n)} remove={async () => { if (await deletePhoto(shown)) setViewing(null) }} />

  const ask = (at: 'start' | 'end') => answers(itemsFor(i.job)).filter(x => x.at === at && x.id !== 'safety')
  const rooms = i.rooms.map(r => r.name)
  return (
    <main className="gi-page">
      <button className="gi-plain" onClick={back}>Back</button>
      <h1>Finish the notes</h1>
      <section>
        <h2>Just between us</h2>
        <p>Do these away from the insured. Someone senior confirms the cause before the report goes out.</p>
        {ask('end').filter(x => x.onScreenOnly).map(x => <Fact key={x.id} room={i.job} item={x} rooms={rooms} put={put} startOpen />)}
      </section>
      <Fold title="Reports and repairs" items={ask('end').filter(x => !x.onScreenOnly)} room={i.job} rooms={rooms} put={put} />
      <Fold title="The house, and who you met" items={ask('start')} room={i.job} rooms={rooms} put={put} />
      {i.rooms.map(r => {
        const left = missing(r)
        return (
          <details key={r.id} className="gn-room">
            <summary><b>{r.name}</b><small>{[r.condition === 'dry' && 'Dry', plural(photos.filter(p => p.roomId === r.id).length, 'photo'), left.length > 0 && `${left.length} not recorded`].filter(Boolean).join(' · ')}</small></summary>
            {r.answers.notes && <p className="gn-notes">{r.answers.notes as string}</p>}
            {answers(itemsFor(r)).map(x => <Fact key={x.id} room={r} item={x} rooms={roomNames(rooms, r.name)} put={put} />)}
          </details>
        )
      })}
      {photos.length > 0 && (
        <section>
          <h2>Photos</h2>
          <div className="gi-grid">
            {photos.map(p => <button key={p.id} onClick={() => setViewing(p.id)}><Thumb photo={p} /><small>{[i.rooms.find(r => r.id === p.roomId)?.name, title(p)].filter(Boolean).join(': ')}</small></button>)}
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

/** Quick facts, out of the way until wanted. */
function Fold({ title, items, room, rooms, put }: { title: string; items: (Item & { kind: 'answer' })[]; room: Room; rooms: string[]; put: Put }) {
  const left = items.filter(x => valueOf(room, x) === undefined).length
  return (
    <details className="gn-room">
      <summary><b>{title}</b><small>{left ? `${left} not recorded` : 'Done'}</small></summary>
      {items.map(x => <Fact key={x.id} room={room} item={x} rooms={rooms} put={put} />)}
    </details>
  )
}

/** One fact: what was taken down, or the way to fill it in. */
function Fact({ room, item, rooms, put, startOpen = false }: { room: Room; item: Item & { kind: 'answer' }; rooms: string[]; put: Put; startOpen?: boolean }) {
  const [open, setOpen] = useState(false)
  const value = valueOf(room, item)
  if (open || (startOpen && value === undefined)) {
    return (
      <div className="gn-ask">
        <p><b>{startOpen ? item.ask : item.short}</b></p>
        <Answer item={item} value={value} rooms={rooms} done={v => { put(room.id, item.id, v); setOpen(false) }} />
      </div>
    )
  }
  return <button className="gi-row" onClick={() => setOpen(true)}><span>{item.short}</span><b data-done={value !== undefined}>{value === undefined ? (item.id in room.skipped ? 'Left out' : 'Not recorded') : showValue(item, value)}</b></button>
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
