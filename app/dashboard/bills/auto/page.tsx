'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import type { TradeAutoApprove } from '@/lib/bills/auto-approve'
import { billStyles } from '../ui'

// Auto-approve per trade (tech spec §28.10): each trade that has sent
// invoices, how your own decisions on them went, and a switch. Off until you
// turn it on. Only invoices with nothing to look at go through by themselves
// — never over the allocation, a possible duplicate, works not complete or
// changed bank details. Each one is in Done for you with an undo, and an
// undo turns that trade off again.

export default function AutoApprovePage() {
  const [trades, setTrades] = useState<TradeAutoApprove[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)

  const [version, setVersion] = useState(0)
  const load = useCallback(() => setVersion(v => v + 1), [])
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
    if (!res.ok) { alert(j.error ?? 'That didn\'t work.'); return }
    load()
  }

  function toggle(t: TradeAutoApprove) {
    if (!t.enabled && !t.record.ready && !confirm(`${t.trade_name} hasn't built up a track record yet (${t.record.accepted} of ${t.record.decided} approved exactly as read; ${t.record.needed} needed). Turn auto-approve on anyway?`)) return
    void post({ tradeId: t.trade_id, enabled: !t.enabled })
  }

  return (
    <>
      <style>{billStyles}</style>
      <div className="bl-page">
        <div className="bl-header">
          <span className="bl-title">Auto-approve</span>
          <span className="bl-sub">Trades whose clean invoices approve themselves</span>
          <span style={{ flex: 1 }} />
          <Link href="/dashboard/bills" className="bl-btn bl-btn-ghost">Bills to pay</Link>
        </div>
        <div className="bp-box" style={{ marginBottom: 16, fontSize: 13, lineHeight: 1.5 }}>
          When a trade is on, their invoice approves itself only if it&apos;s on a work order, read cleanly, within the allocation and every check passes —
          never over the allocation, a possible duplicate, works not complete, or new or changed bank details. Each one shows in <strong>Done for you</strong> and on the job, with an undo.
          Undoing one puts it back for you to approve and turns that trade off. A trade is suggested once 40 of your recent decisions on their invoices show 39 approved exactly as read.
        </div>
        <div className="bl-table-wrap">
          {error ? <div className="bl-empty bl-err">{error}</div> : !trades ? <div className="bl-empty">Loading…</div> : !trades.length ? <div className="bl-empty">No trade invoices yet.</div> : (
            <table className="bl-table">
              <thead>
                <tr><th>Trade</th><th>Your decisions</th><th>Approved by itself (30 days)</th><th>Auto-approve</th></tr>
              </thead>
              <tbody>
                {trades.map(t => (
                  <tr key={t.trade_id} style={{ cursor: 'default' }}>
                    <td>
                      <div className="bl-strong">{t.trade_name}</div>
                      {t.suggested && <span className="bl-chip bl-chip-info">Ready — suggested</span>}
                      {t.off_reason && !t.enabled && <div className="bl-muted">Turned off: {t.off_reason}</div>}
                    </td>
                    <td>
                      <div>{t.record.accepted} of {t.record.decided} approved exactly as read</div>
                      <div className="bl-muted">{t.record.ready ? 'Clears the bar' : `${Math.max(0, t.record.needed - t.record.decided)} more decisions before it can be suggested`}</div>
                    </td>
                    <td>{t.auto_count || '—'}</td>
                    <td>
                      <div className="bp-actions">
                        <button className={`bl-btn${t.enabled ? ' bl-btn-ok' : ' bl-btn-ghost'}`} disabled={busy === t.trade_id} onClick={() => toggle(t)}>{t.enabled ? 'On' : 'Off'}</button>
                        {t.suggested && <button className="bl-btn bl-btn-ghost" disabled={busy === t.trade_id} onClick={() => post({ tradeId: t.trade_id, action: 'dismiss' })}>Not now</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  )
}
