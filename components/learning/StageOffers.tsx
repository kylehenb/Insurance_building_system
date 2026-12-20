'use client'

import { useCallback, useEffect, useState } from 'react'
import type { Stage } from '@/lib/learning/stages'

// IRC's offers to move a kind of job up (tech spec §24.13): "start trying" or
// "do these on its own", with Accept / Not yet. Sits at the top of the To do
// list, where the offer notifications open (/m/actions), and on the
// dashboard's. The same as answering by voice with decide_card_stage.

type Offer = { type: string; label: string; to: Stage; text: string | null }
type Data = { offers: Offer[]; canChange: boolean }

export function StageOffers({ onMessage }: { onMessage?: (text: string, error?: boolean) => void }) {
  const [data, setData] = useState<Data | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const load = useCallback(() => fetch('/api/learning/stages')
    .then(res => res.ok ? res.json() as Promise<Data> : null)
    .then(json => { if (json) setData(json) })
    .catch(() => {}), [])
  useEffect(() => { void load() }, [load])

  const answer = async (o: Offer, accept: boolean) => {
    setBusy(o.type)
    const res = await fetch('/api/learning/stages', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: o.type, accept }),
    }).catch(() => null)
    const json = await res?.json().catch(() => ({})) ?? {}
    setBusy(null)
    if (!res?.ok) { onMessage?.(json.error ?? 'That couldn’t be changed', true); return }
    onMessage?.(json.text ?? 'Done.')
    await load()
  }

  if (!data?.canChange || !data.offers.length) return null
  return (
    <div className="so">
      {data.offers.map(o => (
        <div key={o.type} className="so-row">
          <div className="so-head">{o.to === 'alone' ? 'IRC wants to do these on its own' : 'IRC wants to start trying'}</div>
          <div className="so-text">{o.text ?? `${o.label}: move up?`}</div>
          <div className="so-actions">
            <button className="so-yes" disabled={busy === o.type} onClick={() => answer(o, true)}>Accept</button>
            <button disabled={busy === o.type} onClick={() => answer(o, false)}>Not yet</button>
          </div>
        </div>
      ))}
      <style>{`
        .so { margin-bottom: 12px; display: flex; flex-direction: column; gap: 8px; }
        .so-row { background: var(--paper); border: 0.5px solid var(--gold, var(--tan)); border-left-width: 3px; border-radius: 8px; padding: 10px 14px; }
        .so-head { font-size: 12px; font-weight: 700; color: var(--tan); text-transform: uppercase; letter-spacing: .4px; }
        .so-text { font-size: 13px; color: var(--ink); line-height: 1.45; margin-top: 4px; }
        .so-actions { display: flex; gap: 8px; margin-top: 8px; }
        .so-actions button { font: inherit; font-size: 12px; border: 0.5px solid var(--line-strong); border-radius: 14px; padding: 4px 14px; background: var(--paper); color: var(--ink); cursor: pointer; }
        .so-actions button.so-yes { background: var(--ink); color: var(--cream); border-color: var(--ink); font-weight: 600; }
        .so-actions button:disabled { opacity: 0.5; cursor: default; }
        .mac .so-text { font-size: 15px; }
        .mac .so-actions button { flex: 1; min-height: 44px; font-size: 15px; border-radius: 22px; }
      `}</style>
    </div>
  )
}
