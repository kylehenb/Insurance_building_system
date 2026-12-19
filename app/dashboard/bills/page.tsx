'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { BILL_KIND_LABELS, hasBlockingFlag, payableAmount, type BillFlag } from '@/lib/bills/types'
import type { BillRow, BillTab, BillTotals } from '@/lib/bills/list'
import { BillPanel } from './BillPanel'
import { billStyles, fmtDate, fmtMoney } from './ui'

// Bills to pay (tech spec §28.6): trade and supplier invoices that came in
// by email, by tab, with the totals at the top. Clicking one opens it beside
// its PDF to match, check, edit, approve or decline.

const TABS: { key: BillTab; label: string }[] = [
  { key: 'received', label: 'Needs approval' },
  { key: 'needs_matching', label: 'Needs matching' },
  { key: 'approved', label: 'Approved' },
  { key: 'rejected', label: 'Declined' },
  { key: 'paid', label: 'Paid' },
  { key: 'all', label: 'All' },
]

const FLAG_ORDER: Record<BillFlag['severity'], number> = { block: 0, warn: 1, info: 2 }

function FlagChips({ flags }: { flags: BillFlag[] }) {
  const shown = [...flags].filter(f => f.severity !== 'info').sort((a, b) => FLAG_ORDER[a.severity] - FLAG_ORDER[b.severity])
  if (!shown.length) return <span className="bl-ok">✓ Checks pass</span>
  const label: Record<BillFlag['code'], string> = {
    over_allocation: 'Over allocation', duplicate: 'Duplicate?', deposit_not_deducted: 'Deposit not taken off', abn_mismatch: 'ABN differs',
    gst_unexpected: 'GST', bank_changed: 'Bank details changed', bank_unverified: 'No verified account', works_incomplete: 'Works not complete',
    arithmetic: 'Doesn\'t add up', no_work_order: 'No work order', no_allocation: 'No allocation', unreadable: 'Couldn\'t read',
  }
  return (
    <span className="bl-chips">
      {shown.map(f => <span key={f.code} className={`bl-chip bl-chip-${f.severity}`} title={f.message}>{label[f.code]}</span>)}
    </span>
  )
}

export default function BillsPage() {
  const [tab, setTab] = useState<BillTab>('received')
  const [bills, setBills] = useState<BillRow[]>([])
  const [totals, setTotals] = useState<BillTotals | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // ?open=<bill id> (from a job's costs, or a link) opens that bill straight away
  const [openId, setOpenId] = useState<string | null>(null)
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('open')
    if (id) setOpenId(id)
  }, [])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // Trades ready for auto-approve (§28.10), asked about once
  const [suggested, setSuggested] = useState<{ trade_id: string; trade_name: string }[]>([])
  useEffect(() => {
    fetch('/api/bills/auto-approve').then(r => (r.ok ? r.json() : { trades: [] }))
      .then(j => setSuggested(((j.trades ?? []) as { trade_id: string; trade_name: string; suggested: boolean }[]).filter(t => t.suggested)))
      .catch(() => null)
  }, [])
  const [busy, setBusy] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/bills?tab=${tab}`)
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'The invoices couldn\'t be loaded.')
      setBills(json.bills)
      setTotals(json.totals)
      setSelected(new Set())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [tab])

  useEffect(() => { load() }, [load])

  async function upload(file: File) {
    setBusy('Reading the invoice…')
    try {
      const form = new FormData()
      form.append('file', file)
      const res = await fetch('/api/bills/upload', { method: 'POST', body: form })
      const json = await res.json()
      if (!res.ok) throw new Error(json.error ?? 'It couldn\'t be added.')
      await load()
      setOpenId(json.billId)
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  // Only invoices with nothing to look at closely can be approved together
  const bulkable = (b: BillRow) => b.status === 'received' && !hasBlockingFlag(b.flags) && !b.on_hold && payableAmount(b) > 0
  async function approveSelected() {
    const ids = [...selected]
    if (!ids.length || !confirm(`Approve ${ids.length} invoice${ids.length === 1 ? '' : 's'}?`)) return
    setBusy(`Approving ${ids.length}…`)
    const failed: string[] = []
    for (const id of ids) {
      const res = await fetch(`/api/bills/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'approve' }) })
      if (!res.ok) failed.push((await res.json()).error ?? 'failed')
    }
    setBusy(null)
    if (failed.length) alert(`${failed.length} couldn't be approved:\n${failed.join('\n')}`)
    load()
  }

  const counts: Partial<Record<BillTab, number>> = totals ? { received: totals.needsApproval, needs_matching: totals.needsMatching, approved: totals.approvedCount } : {}

  return (
    <>
      <style>{billStyles}</style>
      <div className="bl-page">
        <div className="bl-header">
          <span className="bl-title">Bills to pay</span>
          <span className="bl-sub">Trade and supplier invoices — paid within 14 days of arriving</span>
          <span style={{ flex: 1 }} />
          <Link href="/dashboard/bills/runs" className="bl-btn bl-btn-ghost">Payment runs</Link>
          <Link href="/dashboard/bills/auto" className="bl-btn bl-btn-ghost">Auto-approve</Link>
          <Link href="/dashboard/bills/statements" className="bl-btn bl-btn-ghost">Statements</Link>
          <Link href="/dashboard/bills/bank" className="bl-btn bl-btn-ghost">Bank details</Link>
          <input ref={fileRef} type="file" accept="application/pdf,image/*" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; if (f) upload(f) }} />
          <button className="bl-btn" onClick={() => fileRef.current?.click()} disabled={!!busy}>Add an invoice</button>
        </div>

        {suggested.length > 0 && (
          <div className="bp-flag bp-flag-info" style={{ marginBottom: 14 }}>
            {suggested.map(t => t.trade_name).join(', ')} {suggested.length === 1 ? 'has' : 'have'} had invoice after invoice approved exactly as read.
            Let their clean invoices approve themselves? <Link href="/dashboard/bills/auto">Auto-approve</Link>
          </div>
        )}

        {totals && (
          <div className="bl-totals">
            <div className="bl-total"><span>Needs approval</span><strong>{totals.needsApproval}</strong></div>
            <div className={`bl-total${totals.needsMatching ? ' bl-total-warn' : ''}`}><span>Needs matching</span><strong>{totals.needsMatching}</strong></div>
            <div className="bl-total"><span>Approved, to pay</span><strong>{fmtMoney(totals.approvedToPay)}</strong></div>
            <div className="bl-total"><span>Due in the next 7 days</span><strong>{fmtMoney(totals.dueThisWeek)}</strong></div>
            <div className={`bl-total${totals.overdue ? ' bl-total-bad' : ''}`}><span>Past 14 days</span><strong>{fmtMoney(totals.overdue)}</strong></div>
          </div>
        )}

        <div className="bl-tabs">
          {TABS.map(t => (
            <button key={t.key} className={`bl-tab${tab === t.key ? ' active' : ''}`} onClick={() => setTab(t.key)}>
              {t.label}{counts[t.key] ? <span className="bl-count">{counts[t.key]}</span> : null}
            </button>
          ))}
          <span style={{ flex: 1 }} />
          {busy && <span className="bl-muted">{busy}</span>}
          {tab === 'received' && selected.size > 0 && <button className="bl-btn" onClick={approveSelected} disabled={!!busy}>Approve {selected.size} selected</button>}
        </div>

        <div className="bl-table-wrap">
          {loading ? <div className="bl-empty">Loading…</div>
            : error ? <div className="bl-empty bl-err">{error}</div>
              : !bills.length ? <div className="bl-empty">Nothing here.</div>
                : (
                  <table className="bl-table">
                    <thead>
                      <tr>
                        {tab === 'received' && <th style={{ width: 28 }} />}
                        <th>From</th>
                        <th>Job</th>
                        <th>Invoice</th>
                        <th className="bl-r">Amount</th>
                        <th className="bl-r">Allocated</th>
                        <th>Checks</th>
                        <th>Received</th>
                        <th>Pay by</th>
                      </tr>
                    </thead>
                    <tbody>
                      {bills.map(b => {
                        const remaining = b.allocation?.remaining
                        return (
                          <tr key={b.id} onClick={() => setOpenId(b.id)} className={b.on_hold ? 'bl-held' : ''}>
                            {tab === 'received' && (
                              <td onClick={e => e.stopPropagation()}>
                                <input type="checkbox" disabled={!bulkable(b)} title={bulkable(b) ? 'Approve with others' : 'Open it to approve — it needs a closer look'}
                                  checked={selected.has(b.id)} onChange={e => setSelected(s => { const n = new Set(s); if (e.target.checked) n.add(b.id); else n.delete(b.id); return n })} />
                              </td>
                            )}
                            <td>
                              <div className="bl-strong">{b.trade_name ?? b.supplier_name ?? b.from_email ?? '—'}</div>
                              <div className="bl-muted">{BILL_KIND_LABELS[b.kind]}{b.on_hold ? ' · on hold' : ''}</div>
                              {b.payment_run_id && b.status === 'approved' && <span className="bl-chip bl-chip-info">In a payment run</span>}
                              {b.auto_approved && b.status !== 'received' && <span className="bl-chip bl-chip-info" title="Its trade is on auto-approve and every check passed. Open it to undo.">Approved by itself</span>}
                            </td>
                            <td>
                              {b.job_number ? <><div className="bl-mono">{b.job_number}</div><div className="bl-muted bl-clip">{b.address}</div></> : <span className="bl-muted">Not matched</span>}
                            </td>
                            <td><div>{b.invoice_number ?? '—'}</div><div className="bl-muted">{b.work_order_ref ?? ''}</div></td>
                            <td className="bl-r bl-strong">{b.amount_inc_gst != null || b.amount_to_pay != null ? fmtMoney(payableAmount(b)) : '—'}</td>
                            <td className="bl-r">
                              {b.allocation?.allocation != null ? (
                                <>
                                  <div>{fmtMoney(b.allocation.allocation)} <span className="bl-muted">ex</span></div>
                                  {remaining != null && <div className={remaining < 0 ? 'bl-bad' : 'bl-muted'}>{remaining < 0 ? `${fmtMoney(-remaining)} over` : `${fmtMoney(remaining)} left`}</div>}
                                </>
                              ) : <span className="bl-muted">—</span>}
                            </td>
                            <td><FlagChips flags={b.flags} /></td>
                            <td className="bl-muted">{fmtDate(b.received_at)}</td>
                            <td>
                              {b.status === 'paid' ? <span className="bl-muted">Paid {fmtDate(b.paid_at)}</span>
                                : b.status === 'rejected' ? <span className="bl-muted">—</span>
                                  : <><div className={b.days_left != null && b.days_left < 0 ? 'bl-bad' : b.days_left != null && b.days_left <= 3 ? 'bl-warn' : ''}>{fmtDate(b.pay_by)}</div>
                                    <div className="bl-muted">{b.days_left == null ? '' : b.days_left < 0 ? `${-b.days_left} days late` : b.days_left === 0 ? 'today' : `in ${b.days_left} days`}</div></>}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
        </div>
      </div>
      {openId && <BillPanel billId={openId} onClose={() => setOpenId(null)} onChanged={load} />}
    </>
  )
}
