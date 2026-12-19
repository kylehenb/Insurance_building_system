'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useParams } from 'next/navigation'
import { payableAmount } from '@/lib/bills/types'
import type { RunDetail } from '@/lib/bills/runs'
import { formatBsb } from '@/lib/bills/bank'
import { billStyles, fmtDate, fmtMoney } from '../../ui'

// One payment run (tech spec §28.9): the trades and invoices in it, the NAB
// ABA file, marking it paid, and the remittance emails once it is.

const STATUS_LABEL = { draft: 'Draft', exported: 'File downloaded', paid: 'Paid', cancelled: 'Cancelled' } as const
const REMIT_LABEL = { not_sent: 'Not sent', sending: 'Sending…', sent: 'Sent', failed: 'Failed', no_email: 'No email address' } as const

const detailStyles = `
  .pr-steps { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 18px; }
  .pr-step { flex: 1 1 240px; background: var(--paper); border: 1px solid var(--line); border-radius: 8px; padding: 14px 16px; }
  .pr-step h4 { font-size: 11px; letter-spacing: 1px; text-transform: uppercase; color: var(--subtle); margin: 0 0 6px; font-weight: 700; }
  .pr-step p { font-size: 12.5px; color: var(--body); margin: 0 0 10px; line-height: 1.45; }
  .pr-step.done { opacity: 0.7; }
  .pr-status { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 4px; text-transform: uppercase; letter-spacing: 0.5px; background: var(--surface-3); color: var(--body); }
  .pr-status-exported { background: #fff4e0; color: #b45309; }
  .pr-status-paid { background: #eaf4ef; color: #2d6a4f; }
  .pr-sub td { background: var(--surface-4); font-size: 12px; }
  .pr-errbox { background: #fce8e6; color: #8c1d18; border-radius: 6px; padding: 10px 12px; font-size: 13px; margin-bottom: 14px; white-space: pre-line; }
`

export default function PaymentRunPage() {
  const { runId } = useParams<{ runId: string }>()
  const [detail, setDetail] = useState<(RunDetail & { canRemit: boolean }) | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [paidDate, setPaidDate] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Perth' }))

  const load = useCallback(async () => {
    const res = await fetch(`/api/bills/runs/${runId}`)
    const j = await res.json()
    if (!res.ok) { setError(j.error ?? 'The run couldn\'t be loaded.'); return }
    setDetail(j)
  }, [runId])
  useEffect(() => { load() }, [load])

  async function act(body: Record<string, unknown>, label: string) {
    setBusy(label)
    setProblem(null)
    try {
      const res = await fetch(`/api/bills/runs/${runId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const j = await res.json()
      if (!res.ok) throw new Error(j.error ?? 'That didn\'t work.')
      if (body.action === 'remittances') {
        const bad = (j.results as { trade_name: string | null; status: string; error?: string }[]).filter(r => r.status === 'failed' || r.status === 'no_email')
        if (bad.length) setProblem(bad.map(r => `${r.trade_name ?? 'A trade'}: ${r.error ?? r.status}`).join('\n'))
      }
      await load()
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  async function download() {
    setBusy('Making the file…')
    setProblem(null)
    try {
      const res = await fetch(`/api/bills/runs/${runId}/aba`, { method: 'POST' })
      if (!res.ok) throw new Error((await res.json()).error ?? 'The file couldn\'t be made.')
      const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') ?? '')?.[1] ?? 'payment-run.aba'
      const url = URL.createObjectURL(await res.blob())
      const a = document.createElement('a')
      a.href = url
      a.download = name
      a.click()
      URL.revokeObjectURL(url)
      await load()
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  if (error) return <><style>{billStyles}</style><div className="bl-page"><div className="bl-empty bl-err">{error}</div></div></>
  if (!detail) return <><style>{billStyles}</style><div className="bl-page"><div className="bl-empty">Loading…</div></div></>

  const { run, lines, canRemit } = detail
  const open = run.status === 'draft' || run.status === 'exported'
  const unsent = lines.filter(l => l.remittance_status !== 'sent').length

  return (
    <>
      <style>{billStyles + detailStyles}</style>
      <div className="bl-page">
        <div className="bl-header">
          <Link href="/dashboard/bills/runs" className="bl-muted">← Payment runs</Link>
          <span className="bl-title">Payment run {run.run_number}</span>
          <span className={`pr-status pr-status-${run.status}`}>{STATUS_LABEL[run.status]}</span>
          <span style={{ flex: 1 }} />
          {busy && <span className="bl-muted">{busy}</span>}
          {open && <button className="bl-btn bl-btn-ghost" disabled={!!busy} onClick={() => confirm('Cancel this run? The invoices go back to waiting to be paid.') && act({ action: 'cancel' }, 'Cancelling…')}>Cancel run</button>}
        </div>

        <div className="bl-totals">
          <div className="bl-total"><span>Total</span><strong>{fmtMoney(run.total)}</strong></div>
          <div className="bl-total"><span>Trades</span><strong>{lines.length}</strong></div>
          <div className="bl-total"><span>Invoices</span><strong>{lines.reduce((s, l) => s + l.bill_ids.length, 0)}</strong></div>
          <div className="bl-total"><span>{run.status === 'paid' ? 'Paid' : 'Pay on'}</span><strong>{fmtDate(run.paid_at ?? run.pay_date)}</strong></div>
        </div>

        {problem && <div className="pr-errbox">{problem}</div>}

        {run.status !== 'cancelled' && (
          <div className="pr-steps">
            <div className={`pr-step${run.status !== 'draft' ? ' done' : ''}`}>
              <h4>1. Download the ABA file</h4>
              <p>Every account is checked against the trade&apos;s verified one first. Upload the file in NAB Connect (or Internet Banking → batch payments) and authorise it there.{run.export_count > 1 ? ` Downloaded ${run.export_count} times — upload only the latest.` : ''}</p>
              {open && <button className="bl-btn" disabled={!!busy} onClick={download}>{run.status === 'exported' ? 'Download again' : 'Download ABA file'}</button>}
            </div>
            <div className={`pr-step${run.status === 'paid' ? ' done' : ''}`}>
              <h4>2. Mark it paid</h4>
              <p>Once NAB has paid it. The invoices are marked paid on this day.</p>
              {run.status === 'exported' && (
                <div className="bp-actions">
                  <input type="date" className="bp-in" style={{ width: 160 }} value={paidDate} onChange={e => setPaidDate(e.target.value)} />
                  <button className="bl-btn bl-btn-ok" disabled={!!busy} onClick={() => confirm(`Mark run ${run.run_number} (${fmtMoney(run.total)}) paid on ${fmtDate(paidDate)}?`) && act({ action: 'mark_paid', paidDate }, 'Marking paid…')}>Mark paid</button>
                </div>
              )}
              {run.status === 'paid' && <span className="bl-ok">✓ Paid {fmtDate(run.paid_at)}</span>}
            </div>
            <div className="pr-step">
              <h4>3. Send remittances</h4>
              <p>Each trade gets an email from the office with a PDF of what was paid. Each is only sent once.</p>
              {run.status === 'paid' && canRemit && unsent > 0 && (
                <button className="bl-btn" disabled={!!busy} onClick={() => confirm(`Email remittances to ${unsent} trade${unsent === 1 ? '' : 's'}?`) && act({ action: 'remittances' }, 'Sending remittances…')}>
                  Send {unsent} remittance{unsent === 1 ? '' : 's'}
                </button>
              )}
              {run.status === 'paid' && !unsent && <span className="bl-ok">✓ All sent</span>}
              {run.status === 'paid' && !canRemit && <span className="bl-muted">You don&apos;t have permission to send remittances.</span>}
            </div>
          </div>
        )}

        <div className="bl-table-wrap">
          {!lines.length ? <div className="bl-empty">Nothing in this run.</div> : (
            <table className="bl-table">
              <thead>
                <tr>
                  <th>Trade</th>
                  <th>Paid to</th>
                  <th>Reference</th>
                  <th className="bl-r">Amount</th>
                  <th>Remittance</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {lines.map(l => (
                  <FragmentRows key={l.id} line={l} runStatus={run.status} canRemit={canRemit} busy={!!busy}
                    onRemove={() => confirm(`Take ${l.trade_name ?? 'this trade'} out of the run?${run.status === 'exported' ? ' The file will need downloading again.' : ''}`) && act({ action: 'remove_line', lineId: l.id }, 'Taking out…')}
                    onRemit={() => act({ action: 'remittances', lineId: l.id }, 'Sending…')} />
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  )
}

function FragmentRows({ line: l, runStatus, canRemit, busy, onRemove, onRemit }: {
  line: RunDetail['lines'][number]; runStatus: RunDetail['run']['status']; canRemit: boolean; busy: boolean; onRemove: () => void; onRemit: () => void
}) {
  return (
    <>
      <tr>
        <td><div className="bl-strong">{l.trade_name ?? '—'}</div><div className="bl-muted">{l.trade_email ?? 'no email address'}</div></td>
        <td><div>{l.account_name}</div><div className="bl-mono">{formatBsb(l.bsb)} {l.account_number}</div></td>
        <td className="bl-mono">{l.lodgement_ref}</td>
        <td className="bl-r bl-strong">{fmtMoney(l.amount)}</td>
        <td>
          {runStatus === 'paid' ? (
            <>
              <span className={l.remittance_status === 'sent' ? 'bl-ok' : l.remittance_status === 'failed' || l.remittance_status === 'no_email' ? 'bl-bad' : 'bl-muted'}>
                {REMIT_LABEL[l.remittance_status]}{l.remittance_sent_at ? ` ${fmtDate(l.remittance_sent_at)}` : ''}
              </span>
              {l.remittance_error && <div className="bl-muted">{l.remittance_error}</div>}
            </>
          ) : <span className="bl-muted">—</span>}
        </td>
        <td className="bl-r">
          {(runStatus === 'draft' || runStatus === 'exported') && <button className="bl-btn bl-btn-ghost" disabled={busy} onClick={onRemove}>Take out</button>}
          {runStatus === 'paid' && canRemit && l.remittance_status !== 'sent' && l.remittance_status !== 'sending' && (
            <button className="bl-btn bl-btn-ghost" disabled={busy} onClick={onRemit}>{l.remittance_status === 'not_sent' ? 'Send' : 'Try again'}</button>
          )}
        </td>
      </tr>
      {l.bills.map(b => (
        <tr key={b.id} className="pr-sub">
          <td colSpan={2} style={{ paddingLeft: 28 }}>Invoice {b.invoice_number ?? '—'}{b.kind === 'deposit' ? ' (deposit)' : ''}</td>
          <td>{b.job_number ? <Link href={`/dashboard/bills?open=${b.id}`} className="bl-mono">{b.job_number}</Link> : '—'} <span className="bl-muted">{b.address ?? ''}</span></td>
          <td className="bl-r">{fmtMoney(payableAmount(b))}</td>
          <td colSpan={2} />
        </tr>
      ))}
    </>
  )
}
