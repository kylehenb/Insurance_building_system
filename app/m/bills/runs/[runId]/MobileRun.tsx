'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { payableAmount } from '@/lib/bills/types'
import type { RunDetail } from '@/lib/bills/runs'

// The phone's payment run: where it's up to, the next step as one big button
// (download the ABA file → mark paid → send remittances), and each trade
// with its invoices. On an iPhone the file saves to Files, ready to upload
// in NAB Connect.

type Detail = RunDetail & { canRemit: boolean }

const money = (v: number | null | undefined) => (v == null ? '—' : new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(Number(v)))
const date = (s: string | null | undefined) => (s ? new Date(`${s.slice(0, 10)}T00:00:00`).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }) : '—')
const STATUS = { draft: 'ABA file not downloaded yet', exported: 'File downloaded — mark paid once NAB has paid it', paid: 'Paid', cancelled: 'Cancelled' } as const
const REMIT = { not_sent: 'Remittance not sent', sending: 'Sending…', sent: 'Remittance sent', failed: 'Remittance failed', no_email: 'No email address' } as const

export function MobileRun({ runId }: { runId: string }) {
  const [detail, setDetail] = useState<Detail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<{ text: string; err?: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [paidDate, setPaidDate] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Perth' }))

  const load = useCallback(async () => {
    const res = await fetch(`/api/bills/runs/${runId}`)
    const j = await res.json().catch(() => ({}))
    if (!res.ok) { setError(j.error ?? 'The run couldn\'t be loaded.'); return }
    setDetail(j)
  }, [runId])
  useEffect(() => { void load() }, [load])
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 4000); return () => clearTimeout(t) }, [toast])

  async function act(body: Record<string, unknown>, done: string) {
    setBusy(true)
    try {
      const res = await fetch(`/api/bills/runs/${runId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const j = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(j.error ?? 'That didn\'t work.')
      const bad = body.action === 'remittances' ? (j.results as { trade_name: string | null; status: string; error?: string }[]).filter(r => r.status === 'failed' || r.status === 'no_email') : []
      setToast(bad.length ? { text: `Not sent: ${bad.map(r => `${r.trade_name ?? 'a trade'} (${r.status === 'no_email' ? 'no email' : r.error})`).join(', ')}`, err: true } : { text: done })
      await load()
    } catch (err) {
      setToast({ text: err instanceof Error ? err.message : String(err), err: true })
    } finally {
      setBusy(false)
    }
  }

  async function download() {
    setBusy(true)
    try {
      const res = await fetch(`/api/bills/runs/${runId}/aba`, { method: 'POST' })
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? 'The file couldn\'t be made.')
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'payment-run.aba'
      const url = URL.createObjectURL(await res.blob())
      const a = document.createElement('a')
      a.href = url
      a.download = name
      document.body.appendChild(a)
      a.click()
      a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      setToast({ text: `${name} saved — upload it in NAB Connect.` })
      await load()
    } catch (err) {
      setToast({ text: err instanceof Error ? err.message : String(err), err: true })
    } finally {
      setBusy(false)
    }
  }

  if (error) return <div className="mp-empty mp-err">{error}</div>
  if (!detail) return <div className="mp-empty">Loading…</div>
  const { run, lines, canRemit } = detail
  const open = run.status === 'draft' || run.status === 'exported'
  const unsent = lines.filter(l => l.remittance_status !== 'sent').length

  return (
    <>
      <div className="mp-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <div style={{ fontSize: 18, fontWeight: 700 }}>Run {run.run_number}</div>
          <div style={{ fontSize: 22, fontWeight: 700 }}>{money(run.total)}</div>
        </div>
        <div className="mp-row-sub">{lines.length} trade{lines.length === 1 ? '' : 's'} · {run.status === 'paid' ? `paid ${date(run.paid_at)}` : `pay ${date(run.pay_date)}`}</div>
        <span className={`mp-chip ${run.status === 'paid' ? 'ok' : run.status === 'cancelled' ? 'block' : 'warn'}`}>{STATUS[run.status]}</span>
      </div>

      {open && (
        <div className="mp-card">
          <h2>{run.status === 'draft' ? 'Next: the ABA file' : 'Next: mark it paid'}</h2>
          {run.status === 'draft' && <div className="mp-note">Every account is checked against the trade&apos;s verified one first. The file saves to Files; upload it in NAB Connect and authorise it there.</div>}
          {run.status === 'exported' && (
            <div className="mp-kv"><span>Paid on</span><span><input type="date" value={paidDate} onChange={e => setPaidDate(e.target.value)} style={{ border: 'none', background: 'none', textAlign: 'right' }} /></span></div>
          )}
          <div className="mp-btns" style={{ marginTop: 8 }}>
            {run.status === 'exported' && (
              <button className="mp-btn ok" disabled={busy} onClick={() => confirm(`Mark run ${run.run_number} (${money(run.total)}) paid on ${date(paidDate)}?`) && act({ action: 'mark_paid', paidDate }, 'Marked paid.')}>Mark paid</button>
            )}
            <button className={`mp-btn${run.status === 'draft' ? ' primary' : ''}`} disabled={busy} onClick={download}>{run.status === 'exported' ? 'Download again' : 'Download ABA file'}</button>
          </div>
          {run.export_count > 1 && <div className="mp-note">Downloaded {run.export_count} times — upload only the latest.</div>}
        </div>
      )}

      {run.status === 'paid' && (
        <div className="mp-card">
          <h2>Remittances</h2>
          {!canRemit ? <div className="mp-note">You don&apos;t have permission to send remittances.</div>
            : unsent ? (
              <button className="mp-btn primary" style={{ width: '100%' }} disabled={busy} onClick={() => confirm(`Email remittances to ${unsent} trade${unsent === 1 ? '' : 's'}?`) && act({ action: 'remittances' }, 'Remittances sent.')}>
                Send {unsent} remittance{unsent === 1 ? '' : 's'}
              </button>
            ) : <span className="mp-chip ok">All sent</span>}
        </div>
      )}

      <div className="mp-section">Trades</div>
      <div className="mp-list">
        {lines.map(l => (
          <div key={l.id} className="mp-row" style={{ alignItems: 'flex-start' }}>
            <div className="mp-row-main">
              <div className="mp-row-title">{l.trade_name ?? 'A trade'}</div>
              <div className="mp-row-sub">{l.account_name} · BSB {l.bsb.slice(0, 3)}-{l.bsb.slice(3)} · …{l.account_number.slice(-4)}</div>
              {l.bills.map(b => (
                <div key={b.id} className="mp-row-sub">
                  {b.invoice_number ? `#${b.invoice_number}` : 'Invoice'}{b.job_number ? <> · <Link href={`/m/bills/${b.id}`}>{b.job_number}</Link></> : ''} · {money(payableAmount(b))}
                </div>
              ))}
              {run.status === 'paid' && <span className={`mp-chip ${l.remittance_status === 'sent' ? 'ok' : l.remittance_status === 'not_sent' ? 'warn' : 'block'}`}>{REMIT[l.remittance_status]}</span>}
              {l.remittance_error && <div className="mp-row-sub">{l.remittance_error}</div>}
              <div className="mp-btns" style={{ marginTop: 6 }}>
                {open && <button className="mp-btn" disabled={busy} onClick={() => confirm(`Take ${l.trade_name ?? 'this trade'} out of the run?`) && act({ action: 'remove_line', lineId: l.id }, 'Taken out.')}>Take out</button>}
                {run.status === 'paid' && canRemit && (l.remittance_status === 'failed' || l.remittance_status === 'no_email' || l.remittance_status === 'not_sent') && (
                  <button className="mp-btn" disabled={busy} onClick={() => act({ action: 'remittances', lineId: l.id }, 'Sent.')}>{l.remittance_status === 'not_sent' ? 'Send' : 'Try again'}</button>
                )}
              </div>
            </div>
            <div className="mp-row-end">{money(l.amount)}</div>
          </div>
        ))}
      </div>

      {open && (
        <button className="mp-btn danger" style={{ width: '100%' }} disabled={busy} onClick={() => confirm('Cancel this run? The invoices go back to waiting to be paid.') && act({ action: 'cancel' }, 'Cancelled.')}>Cancel run</button>
      )}
      {toast && <div className={`mp-toast${toast.err ? ' err' : ''}`}>{toast.text}</div>}
    </>
  )
}
