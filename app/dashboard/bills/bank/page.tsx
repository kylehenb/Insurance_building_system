'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import type { BankChangeView } from '@/lib/bills/bank-changes'
import { bankForBsb, bankProblems, formatBsb } from '@/lib/bills/bank'
import { billStyles, fmtDate } from '../ui'

// Trade bank details (tech spec §28.5), owner only. Money only goes to an
// account approved here. New details come from trades' invoices, or the
// one-off look through past invoice emails; a change to an account already
// verified must be confirmed by phone on the number on file first — a
// changed account on an invoice is a known scam.

interface TradeRow {
  id: string
  business_name: string | null
  primary_trade: string | null
  status: string | null
  phone: string | null
  swept: boolean
  account: { bsb: string; account_number: string; account_name: string | null; bank: string | null; verified_at: string } | null
}

interface BankData {
  pending: BankChangeView[]
  decided: BankChangeView[]
  trades: TradeRow[]
  sweep: { remaining: number; done: number }
}

const SOURCE_LABEL: Record<BankChangeView['source'], string> = { invoice: 'From an invoice', email_sweep: 'From past invoice emails', manual: 'Entered by hand' }

function PendingCard({ change, onDone }: { change: BankChangeView; onDone: () => void }) {
  const [confirmedWith, setConfirmedWith] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const act = async (action: 'approve' | 'reject') => {
    if (action === 'reject' && !confirm('Reject these details? They won\'t be used.')) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/bills/bank', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, changeId: change.id, confirmedWith }) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j.error ?? 'That didn\'t work.')
      onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="bp-box" style={{ background: change.is_change ? '#fff5f4' : undefined, borderColor: change.is_change ? '#f0b8b3' : undefined }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <strong style={{ fontSize: 15 }}>{change.trade_name ?? 'Unknown trade'}</strong>
        <span className="bl-muted">{SOURCE_LABEL[change.source]}{change.source_note ? ` — ${change.source_note}` : ''} · {fmtDate(change.created_at)}</span>
      </div>
      {change.is_change && (
        <div className="bp-flag bp-flag-block" style={{ marginTop: 8 }}>
          <strong>This CHANGES an account you already verified.</strong> Invoice scams work exactly like this. Call {change.trade_name ?? 'the trade'} on the number you have on file{change.trade_phone ? ` (${change.trade_phone})` : ''} — not a number on the invoice or in the email — and confirm the new details before approving.
        </div>
      )}
      {change.conflicts && <div className="bp-flag bp-flag-warn" style={{ marginTop: 8 }}>Their invoices show more than one account — check which is right.</div>}
      <div style={{ display: 'grid', gridTemplateColumns: change.is_change ? '1fr 1fr' : '1fr', gap: 10, marginTop: 10 }}>
        {change.is_change && (
          <div>
            <div className="bl-muted">Verified now</div>
            <div className="bl-mono" style={{ fontSize: 14 }}>{formatBsb(change.old_bsb)} {change.old_account_number}</div>
            <div className="bl-muted">{bankForBsb(change.old_bsb) ?? ''} {change.old_account_name ?? ''}</div>
          </div>
        )}
        <div>
          <div className="bl-muted">{change.is_change ? 'Proposed new account' : 'Proposed account'}</div>
          <div className="bl-mono" style={{ fontSize: 16, color: 'var(--ink)' }}>BSB {formatBsb(change.bsb)} · Acc {change.account_number}</div>
          <div className="bl-muted">{change.bank_name ?? 'Bank not recognised from the BSB'}{change.account_name ? ` · ${change.account_name}` : ''}</div>
        </div>
      </div>
      {change.is_change && (
        <div className="bp-field" style={{ marginTop: 10 }}>
          <label>Who at {change.trade_name ?? 'the trade'} confirmed it by phone?</label>
          <input value={confirmedWith} placeholder="Name, and the number you called" onChange={e => setConfirmedWith(e.target.value)} />
        </div>
      )}
      {error && <div className="bp-flag bp-flag-block" style={{ marginTop: 8 }}>{error}</div>}
      <div className="bp-actions" style={{ marginTop: 10 }}>
        <button className="bl-btn bl-btn-ok" disabled={busy || (change.is_change && !confirmedWith.trim())} onClick={() => act('approve')}>
          {change.is_change ? 'I\'ve confirmed by phone — approve the change' : 'Approve these details'}
        </button>
        <button className="bl-btn bl-btn-ghost" disabled={busy} onClick={() => act('reject')}>Reject</button>
      </div>
    </div>
  )
}

function EnterForm({ trade, onDone }: { trade: TradeRow; onDone: () => void }) {
  const [bsb, setBsb] = useState('')
  const [acc, setAcc] = useState('')
  const [name, setName] = useState('')
  const [confirmedWith, setConfirmedWith] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const problems = bsb || acc ? bankProblems(bsb, acc) : []
  const save = async () => {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/bills/bank', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'enter', tradeId: trade.id, bsb, accountNumber: acc, accountName: name, confirmedWith }) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j.error ?? 'It couldn\'t be saved.')
      onDone()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="bp-box">
      {trade.account && <div className="bp-flag bp-flag-block">This replaces the verified account. Only change it after calling {trade.business_name} on the number on file{trade.phone ? ` (${trade.phone})` : ''}.</div>}
      <div className="bp-grid" style={{ gridTemplateColumns: '120px 1fr 1fr' }}>
        <div className="bp-field"><label>BSB</label><input value={bsb} onChange={e => setBsb(e.target.value)} placeholder="000-000" /></div>
        <div className="bp-field"><label>Account number</label><input value={acc} onChange={e => setAcc(e.target.value)} /></div>
        <div className="bp-field"><label>Account name</label><input value={name} onChange={e => setName(e.target.value)} /></div>
      </div>
      {bsb.replace(/\D/g, '').length === 6 && <div className="bl-muted" style={{ marginTop: 4 }}>{bankForBsb(bsb) ?? 'Bank not recognised from the BSB'}</div>}
      {trade.account && (
        <div className="bp-field" style={{ marginTop: 8 }}>
          <label>Who confirmed it by phone?</label>
          <input value={confirmedWith} onChange={e => setConfirmedWith(e.target.value)} />
        </div>
      )}
      {problems.length > 0 && <div className="bl-muted bl-warn" style={{ marginTop: 6 }}>{problems.join(' ')}</div>}
      {error && <div className="bp-flag bp-flag-block" style={{ marginTop: 6 }}>{error}</div>}
      <div className="bp-actions" style={{ marginTop: 8 }}>
        <button className="bl-btn" disabled={busy || problems.length > 0 || !bsb || !acc || (!!trade.account && !confirmedWith.trim())} onClick={save}>Save as verified</button>
      </div>
    </div>
  )
}

export default function BankDetailsPage() {
  const [data, setData] = useState<BankData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [onlyMissing, setOnlyMissing] = useState(true)
  const [editing, setEditing] = useState<string | null>(null)
  const [sweeping, setSweeping] = useState(false)
  const [sweepNote, setSweepNote] = useState<string | null>(null)

  const load = useCallback(async () => {
    const res = await fetch('/api/bills/bank')
    const j = await res.json()
    if (!res.ok) { setError(j.error ?? 'Bank details couldn\'t be loaded.'); return }
    setData(j)
  }, [])
  useEffect(() => { load() }, [load])

  // The one-off look through past invoice emails: runs in rounds until done or stopped
  const sweep = async () => {
    setSweeping(true)
    setSweepNote('Looking through past invoice emails…')
    let proposed = 0
    const conflicting: string[] = []
    try {
      for (let round = 0; round < 40; round++) {
        const res = await fetch('/api/bills/bank', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'sweep' }) })
        const j = await res.json()
        if (!res.ok) throw new Error(j.error ?? 'The look through emails stopped.')
        proposed += j.sweep.proposed
        conflicting.push(...j.sweep.conflicting)
        setSweepNote(`Found details for ${proposed} so far — ${j.sweep.remaining} trades left to look at…`)
        await load()
        if (j.sweep.remaining <= 0 || j.sweep.looked === 0) break
      }
      setSweepNote(`Done: ${proposed} trades' details found and waiting for your approval below.${conflicting.length ? ` Different accounts on different invoices: ${conflicting.join(', ')}.` : ''}`)
    } catch (err) {
      setSweepNote(err instanceof Error ? err.message : String(err))
    } finally {
      setSweeping(false)
    }
  }

  const trades = useMemo(() => {
    if (!data) return []
    const q = query.trim().toLowerCase()
    return data.trades.filter(t => (!onlyMissing || !t.account) && (!q || `${t.business_name ?? ''} ${t.primary_trade ?? ''}`.toLowerCase().includes(q)))
  }, [data, query, onlyMissing])

  return (
    <>
      <style>{billStyles}</style>
      <div className="bl-page" style={{ maxWidth: 1000 }}>
        <div className="bl-header">
          <Link href="/dashboard/bills" className="bl-muted">← Bills to pay</Link>
          <span className="bl-title">Bank details</span>
          <span className="bl-sub">Only accounts approved here are ever paid</span>
        </div>
        {error && <div className="bp-flag bp-flag-block">{error}</div>}
        {!data ? <div className="bl-muted">Loading…</div> : (
          <>
            <div className="bp-sec" style={{ borderTop: 'none' }}>
              <h4>Waiting for your approval ({data.pending.length})</h4>
              {data.pending.length === 0 && <div className="bl-muted">Nothing waiting.</div>}
              {[...data.pending].sort((a, b) => Number(b.is_change) - Number(a.is_change)).map(c => <PendingCard key={c.id} change={c} onDone={load} />)}
            </div>

            <div className="bp-sec">
              <h4>Fill in existing trades from past invoices</h4>
              <div className="bl-muted" style={{ marginBottom: 8 }}>
                Reads each active trade&apos;s most recent invoice emails in Gmail and puts the bank details it finds here for you to approve. Nothing is used until you approve it.
                {' '}{data.sweep.done} trades looked at; {data.sweep.remaining} still to look at.
              </div>
              <div className="bp-actions">
                <button className="bl-btn" disabled={sweeping || data.sweep.remaining === 0} onClick={sweep}>{sweeping ? 'Looking…' : data.sweep.done ? 'Carry on looking' : 'Look through past invoices'}</button>
                {sweepNote && <span className="bl-muted">{sweepNote}</span>}
              </div>
            </div>

            <div className="bp-sec">
              <h4>Trades</h4>
              <div className="bp-actions" style={{ marginBottom: 10 }}>
                <input className="bp-in" style={{ maxWidth: 280 }} placeholder="Find a trade" value={query} onChange={e => setQuery(e.target.value)} />
                <label className="bp-check"><input type="checkbox" checked={onlyMissing} onChange={e => setOnlyMissing(e.target.checked)} /> Only trades without verified details</label>
              </div>
              <div className="bl-table-wrap">
                <table className="bl-table">
                  <thead><tr><th>Trade</th><th>Verified account</th><th /></tr></thead>
                  <tbody>
                    {trades.slice(0, 200).map(t => (
                      <tr key={t.id} style={{ cursor: 'default' }}>
                        <td><div className="bl-strong">{t.business_name ?? '—'}</div><div className="bl-muted">{t.primary_trade ?? ''}{t.status !== 'active' ? ` · ${t.status}` : ''}</div></td>
                        <td>
                          {t.account
                            ? <><div className="bl-mono">{t.account.bsb} {t.account.account_number}</div><div className="bl-muted">{t.account.bank ?? ''} {t.account.account_name ?? ''} · verified {fmtDate(t.account.verified_at)}</div></>
                            : <span className="bl-muted">{data.pending.some(p => p.trade_id === t.id) ? 'Waiting for approval above' : 'None'}</span>}
                          {editing === t.id && <EnterForm trade={t} onDone={() => { setEditing(null); load() }} />}
                        </td>
                        <td className="bl-r"><button className="bl-btn bl-btn-ghost" onClick={() => setEditing(editing === t.id ? null : t.id)}>{editing === t.id ? 'Close' : t.account ? 'Change' : 'Enter'}</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {trades.length > 200 && <div className="bl-empty">Showing 200 — search to find others.</div>}
              </div>
            </div>

            {data.decided.length > 0 && (
              <div className="bp-sec">
                <h4>Recent decisions (a permanent record)</h4>
                {data.decided.map(d => (
                  <div key={d.id} className="bp-kv">
                    <span>{d.trade_name} · {formatBsb(d.bsb)} …{d.account_number.slice(-4)} · {SOURCE_LABEL[d.source]}</span>
                    <span>{d.status}{d.confirmed_with ? ` (confirmed with ${d.confirmed_with})` : ''} · {fmtDate(d.decided_at)}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </>
  )
}
