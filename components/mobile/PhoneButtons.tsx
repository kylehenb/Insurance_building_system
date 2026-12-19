'use client'

import { useState } from 'react'

// Text and Call buttons for a contact on the phone view (tech spec §30).
// With the business number set up they go through IRC: Text opens the
// conversation in the Phone tab, Call rings your own phone then connects
// you from the business number. Without it they fall back to your phone's
// own Messages and Phone apps.

export function PhoneButtons({ phone, jobId, business, canText }: { phone: string; jobId?: string | null; business: boolean; canText: boolean }) {
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const plain = phone.replace(/\s+/g, '')
  const btn = { padding: '8px 12px' }

  if (!business) {
    return (
      <>
        {canText && <a className="mp-btn" href={`sms:${plain}`} style={btn}>Text</a>}
        <a className="mp-btn" href={`tel:${plain}`} style={btn}>Call</a>
      </>
    )
  }

  const call = () => {
    setBusy(true)
    fetch('/api/phone/calls', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: phone, job_id: jobId ?? undefined }) })
      .then(async r => {
        const j = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(j.error || 'The call couldn’t be started')
        setMsg({ text: 'Ringing your phone — answer it to be connected.' })
      })
      .catch((e: Error) => setMsg({ text: e.message, bad: true }))
      .finally(() => { setBusy(false); setTimeout(() => setMsg(null), 6000) })
  }

  const textHref = `/m/phone?c=${encodeURIComponent(phone)}${jobId ? `&job=${jobId}` : ''}`
  return (
    <>
      {canText && <a className="mp-btn" href={textHref} style={btn}>Text</a>}
      <button className="mp-btn" onClick={call} disabled={busy} style={btn}>{busy ? 'Calling…' : 'Call'}</button>
      {msg && (
        <div role="status" style={{ position: 'fixed', left: 12, right: 12, bottom: 'calc(env(safe-area-inset-bottom) + 72px)', zIndex: 60, padding: '12px 14px', borderRadius: 12, background: msg.bad ? '#8a2a1f' : 'var(--ink)', color: 'var(--cream)', fontSize: 14 }}>
          {msg.text}
        </div>
      )}
    </>
  )
}
