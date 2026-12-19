'use client'

import { useEffect, useState } from 'react'
import type { TradeAutoApprove } from '@/lib/bills/auto-approve'

// Each trade's auto-approve switch and track record (/api/bills/auto-approve).

export function MobileAutoApprove() {
  const [trades, setTrades] = useState<TradeAutoApprove[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    let gone = false
    fetch('/api/bills/auto-approve')
      .then(async res => ({ ok: res.ok, j: await res.json().catch(() => ({})) }))
      .then(({ ok, j }) => { if (gone) return; if (ok) setTrades(j.trades); else setError(j.error ?? 'Couldn\'t load.') })
    return () => { gone = true }
  }, [version])

  async function post(body: Record<string, unknown>) {
    setBusy(String(body.tradeId))
    const res = await fetch('/api/bills/auto-approve', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    const j = await res.json().catch(() => ({}))
    setBusy(null)
    if (!res.ok) { setError(j.error ?? 'That didn\'t work.'); return }
    setVersion(v => v + 1)
  }

  function toggle(t: TradeAutoApprove) {
    if (!t.enabled && !t.record.ready && !confirm(`${t.trade_name} hasn't built up a track record yet (${t.record.accepted} of ${t.record.decided}). Turn it on anyway?`)) return
    void post({ tradeId: t.trade_id, enabled: !t.enabled })
  }

  return (
    <>
      <div className="mp-note">
        A trade that&apos;s on has its clean invoices approve themselves: on a work order, within the allocation, every check passed. Never over the allocation, a possible duplicate or changed bank details. Each is in Done for you; undoing one turns the trade off.
      </div>
      {error && <div className="mp-card mp-err">{error}</div>}
      {!trades ? <div className="mp-empty">Loading…</div> : !trades.length ? <div className="mp-empty">No trade invoices yet.</div> : (
        <div className="mp-list">
          {trades.map(t => (
            <div key={t.trade_id} className="mp-row" style={{ alignItems: 'flex-start' }}>
              <div className="mp-row-main">
                <div className="mp-row-title">{t.trade_name}</div>
                <div className="mp-row-sub">{t.record.accepted} of {t.record.decided} approved as read{t.auto_count ? ` · ${t.auto_count} by itself this month` : ''}</div>
                {t.suggested && <span className="mp-chip ok">Ready — suggested</span>}
                {t.off_reason && !t.enabled && <div className="mp-row-sub">Turned off: {t.off_reason}</div>}
                {t.suggested && <button className="mp-btn" style={{ marginTop: 6 }} disabled={busy === t.trade_id} onClick={() => post({ tradeId: t.trade_id, action: 'dismiss' })}>Not now</button>}
              </div>
              <button className={`mp-btn${t.enabled ? ' ok' : ''}`} style={{ minWidth: 72 }} disabled={busy === t.trade_id} onClick={() => toggle(t)}>{t.enabled ? 'On' : 'Off'}</button>
            </div>
          ))}
        </div>
      )}
    </>
  )
}
