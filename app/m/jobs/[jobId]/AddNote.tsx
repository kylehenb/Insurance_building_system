'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'

// Add a note to the job from the phone: the Comms feed's note box
// (POST /api/communications/notes, permission jobs.notes). Dictation works
// in the box with the keyboard's microphone.

export function AddNote({ jobId }: { jobId: string }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save() {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/communications/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ job_id: jobId, note: text }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(body.error ?? 'The note couldn\'t be saved.')
      setText('')
      setOpen(false)
      router.refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The note couldn\'t be saved.')
    } finally {
      setBusy(false)
    }
  }

  if (!open) return <button className="mp-btn" style={{ width: '100%', marginBottom: 10 }} onClick={() => setOpen(true)}>+ Add a note</button>
  return (
    <div className="mp-card">
      <textarea value={text} onChange={e => setText(e.target.value)} placeholder="What happened?" autoFocus />
      {error && <div className="mp-note mp-err">{error}</div>}
      <div className="mp-btns" style={{ marginTop: 8 }}>
        <button className="mp-btn" onClick={() => { setOpen(false); setText('') }} disabled={busy}>Cancel</button>
        <button className="mp-btn primary" onClick={save} disabled={busy || !text.trim()}>{busy ? 'Saving…' : 'Save note'}</button>
      </div>
    </div>
  )
}
