// Guided inspections kept on the phone (IndexedDB). Everything is saved as it
// happens: a photo is only ticked off once it's stored, in the same step as
// the checklist. Unlike the field app's photo store, a failed save is thrown,
// so the inspector is told rather than finding out later.
import type { Inspection } from '@/lib/guided-inspection/checklist'
import type { GuidedJob } from '@/lib/guided-inspection/job'
import type { Place } from './call'

export type SavedInspection = { id: string; job: GuidedJob; inspection: Inspection; /** Where the call was up to. */ place?: Place; startedAt: string; savedAt: string }
export type SavedPhoto = {
  id: string
  inspectionId: string
  roomId: string
  /** The checklist item it's for, or 'extra'. */
  item: string
  note: string
  file: Blob
  thumb: Blob | null
  takenAt: number
}

let opening: Promise<IDBDatabase> | null = null

function open(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open('irc-guided', 1)
    req.onupgradeneeded = () => {
      req.result.createObjectStore('inspections', { keyPath: 'id' })
      req.result.createObjectStore('photos', { keyPath: 'id' }).createIndex('inspectionId', 'inspectionId')
    }
    req.onsuccess = () => {
      // iPhone can close it while the app is in the background: open it again next time
      req.result.onclose = () => { opening = null }
      resolve(req.result)
    }
    req.onerror = () => reject(req.error)
  }).catch(err => { opening = null; throw err })
  return opening
}

type Stores = { inspections: IDBObjectStore; photos: IDBObjectStore }

async function once<T>(mode: IDBTransactionMode, work: (s: Stores) => IDBRequest<T> | void): Promise<T> {
  const db = await open()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['inspections', 'photos'], mode)
    const req = work({ inspections: tx.objectStore('inspections'), photos: tx.objectStore('photos') })
    tx.oncomplete = () => resolve(req?.result as T)
    tx.onerror = tx.onabort = () => reject(tx.error ?? new Error('The phone didn’t save that'))
  })
}

async function run<T>(mode: IDBTransactionMode, work: (s: Stores) => IDBRequest<T> | void): Promise<T> {
  try {
    return await once(mode, work)
  } catch {
    // iPhone drops the connection after a while in the background
    opening = null
    return once(mode, work)
  }
}

export const loadInspection = (id: string) => run<SavedInspection | undefined>('readonly', s => s.inspections.get(id))
export const listInspections = () => run<SavedInspection[]>('readonly', s => s.inspections.getAll())
export const listPhotos = async (inspectionId: string) =>
  (await run<SavedPhoto[]>('readonly', s => s.photos.index('inspectionId').getAll(inspectionId))).sort((a, b) => a.takenAt - b.takenAt)

/** The checklist, with any photos added or deleted at the same moment. All of it is saved, or none. */
export const save = (i: SavedInspection, photos: { put?: SavedPhoto; remove?: string[] } = {}) =>
  run<void>('readwrite', s => {
    if (photos.put) s.photos.put(photos.put)
    for (const id of photos.remove ?? []) s.photos.delete(id)
    s.inspections.put(i)
  })

/** Used for starting the practice job again. */
export const forget = async (id: string) => {
  const photos = await listPhotos(id)
  await run<void>('readwrite', s => {
    for (const p of photos) s.photos.delete(p.id)
    s.inspections.delete(id)
  })
}
