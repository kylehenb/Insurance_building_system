'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { BILL_KIND_LABELS, payableAmount } from '@/lib/bills/types'
import type { Candidate, PaymentRun, PaymentSettings } from '@/lib/bills/runs'
import { billStyles, fmtDate, fmtMoney } from '../ui'

// Payment runs (tech spec §28.9): pick the approved invoices to pay on a day
// (the ones due by then are ticked), make the run, download the NAB ABA file,
// mark it paid and send the remittances. Only trades with a verified bank
// account can go in. The NAB direct entry details are set here once.

type RunRow = PaymentRun & { line_count: number; remittances_sent: number }

const STATUS_LABEL: Record<PaymentRun['status'], string> = { draft: 'Draft', exported: 'File downloaded', paid: 'Paid', cancelled: 'Cancelled' }

const runStyles = `
  .pr-status { font-size: 11px; font-weight: 700; padding: 3px 8px; border-radius: 4px; text-transform: uppercase; letter-spacing: 0.5px; background: var(--surface-3); color: var(--body); }
  .pr-status-exported { background: #fff4e0; color: #b45309; }
  .pr-status-paid { background: #eaf4ef; color: #2d6a4f; }
  .pr-status-cancelled { opacity: 0.6; }
  .pr-box { background: var(--paper); border: 1px solid var(--line); border-radius: 8px; padding: 16px 18px; margin-bottom: 18px; }
  .pr-box h3 { font-size: 14px; font-weight: 700; color: var(--ink); margin: 0 0 10px; }
  .pr-row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
  .pr-settings { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 10px 14px; }
  .pr-note { font-size: 12.5px; color: var(--subtle); line-height: 1.5; margin: 6px 0 10px; }
  .pr-warnbox { background: #fff4e0; color: #7a4a06; border-radius: 6px; padding: 10px 12px; font-size: 13px; margin-bottom: 14px; }
`

function Settings({ onSaved }: { onSaved: () => void }) {
  const [s, setS] = useState<(PaymentSettings & { saved: boolean }) | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  useEffect(() => {
    fetch('/api/bills/payment-settings').then(r => r.json()).then(j => setS(j.settings ?? null))
  }, [])
  if (!s) return <div className="bl-muted">Loading…</div>
  const set = (k: keyof PaymentSettings, v: string | boolean) => setS({ ...s, [k]: v })
  async function save() {
    setBusy(true)
    setMsg(null)
    const res = await fetch('/api/bills/payment-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(s) })
    const j = await res.json()
    setBusy(false)
    if (!res.ok) { setMsg(j.error ?? 'They couldn\'t be saved.'); return }
    setS(j.settings)
    setMsg('Saved.')
    onSaved()
  }
  const field = (k: keyof PaymentSettings, label: string, hint: string, max?: number) => (
    <div className="bp-field">
      <label>{label}</label>
      <input value={String(s[k] ?? '')} maxLength={max} onChange={e => set(k, e.target.value)} />
      <span className="bl-muted">{hint}</span>
    </div>
  )
  return (
    <>
      <p className="pr-note">
        NAB gives these when direct entry (batch payments) is set up on the account you pay from — ask NAB for your
        <strong> APCA / direct entry user ID</strong> and the <strong>user name</strong> to put in the file, and whether the file must
        <strong> self-balance</strong> (most NAB Connect files don&apos;t).
      </p>
      <div className="pr-settings">
        {field('apca_id', 'APCA user ID', '6 digits, from NAB', 6)}
        {field('user_name', 'User name', 'As NAB has it (up to 26)', 26)}
        {field('from_bsb', 'Pay from BSB', '000-000', 7)}
        {field('from_account', 'Pay from account', 'Account number', 9)}
        {field('remitter_name', 'Shows on trades\' statements as', 'Up to 16 letters', 16)}
        {field('description', 'File description', 'e.g. CREDITORS (up to 12)', 12)}
      </div>
      <label className="bp-check" style={{ marginTop: 10 }}>
        <input type="checkbox" checked={s.self_balancing} onChange={e => set('self_balancing', e.target.checked)} />
        <span>Add a balancing debit line from the pay-from account (only if NAB asks for a self-balancing file)</span>
      </label>
      <div className="pr-row">
        <button className="bl-btn" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save settings'}</button>
        {msg && <span className={msg === 'Saved.' ? 'bl-ok' : 'bl-err'}>{msg}</span>}
      </div>
    </>
  )
}

export default function PaymentRunsPage() {
  const router = useRouter()
  const [payDate, setPayDate] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Perth' }))
  const [runs, setRuns] = useState<RunRow[]>([])
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [settingsSaved, setSettingsSaved] = useState(true)
  const [showSettings, setShowSettings] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await fetch(`/api/bills/runs?payDate=${payDate}`)
      const j = await res.json()
      if (!res.ok) throw new Error(j.error ?? 'The payment runs couldn\'t be loaded.')
      setRuns(j.runs)
      setCandidates(j.candidates)
      setSettingsSaved(j.settingsSaved)
      if (!j.settingsSaved) setShowSettings(true)
      // The ones due by the pay day, and payable, start ticked
      setPicked(new Set((j.candidates as Candidate[]).filter(c => c.due && !c.problem).map(c => c.id)))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [payDate])
  useEffect(() => { load() }, [load])

  const pickedTotal = useMemo(() => candidates.filter(c => picked.has(c.id)).reduce((s, c) => s + payableAmount(c), 0), [candidates, picked])
  const pickedTrades = useMemo(() => new Set(candidates.filter(c => picked.has(c.id)).map(c => c.trade_id)).size, [candidates, picked])

  async function makeRun() {
    if (!picked.size) return
    setBusy(true)
    try {
      const res = await fetch('/api/bills/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payDate, billIds: [...picked] }) })
      const j = await res.json()
      if (!res.ok) throw new Error(j.error ?? 'The run couldn\'t be made.')
      if (j.skipped?.length) alert(`${j.skipped.length} left out:\n${j.skipped.map((s: { reason: string }) => s.reason).join('\n')}`)
      router.push(`/dashboard/bills/runs/${j.run.id}`)
    } catch (err) {
      alert(err instanceof Error ? err.message : String(err))
      setBusy(false)
    }
  }

  const open = runs.filter(r => r.status === 'draft' || r.status === 'exported')

  return (
    <>
      <style>{billStyles + runStyles}</style>
      <div className="bl-page">
        <div className="bl-header">
          <span className="bl-title">Payment runs</span>
          <span className="bl-sub">Approved invoices paid together through a NAB ABA file</span>
          <span style={{ flex: 1 }} />
          <Link href="/dashboard/bills" className="bl-btn bl-btn-ghost">Bills to pay</Link>
          <Link href="/dashboard/bills/bank" className="bl-btn bl-btn-ghost">Bank details</Link>
          <button className="bl-btn bl-btn-ghost" onClick={() => setShowSettings(v => !v)}>Payment settings</button>
        </div>

        {!settingsSaved && !loading && (
          <div className="pr-warnbox">Fill in the payment settings before the first ABA file can be made — you can make a run now and download it once they&apos;re saved.</div>
        )}
        {showSettings && (
          <div className="pr-box">
            <h3>Payment settings</h3>
            <Settings onSaved={() => { setSettingsSaved(true); setShowSettings(false) }} />
          </div>
        )}

        {open.length > 0 && (
          <div className="pr-warnbox">
            {open.map(r => (
              <div key={r.id}>
                Run {r.run_number} ({fmtMoney(r.total)}, pay {fmtDate(r.pay_date)}) is {r.status === 'draft' ? 'waiting to be downloaded' : 'downloaded but not marked paid'} —{' '}
                <Link href={`/dashboard/bills/runs/${r.id}`}>open it</Link>
              </div>
            ))}
          </div>
        )}

        <div className="pr-box">
          <h3>New payment run</h3>
          <div className="pr-row">
            <label className="bl-muted" htmlFor="pr-date">Pay on</label>
            <input id="pr-date" type="date" className="bp-in" style={{ width: 160 }} value={payDate} onChange={e => e.target.value && setPayDate(e.target.value)} />
            <span className="bl-muted">Invoices due by then (and every deposit) are ticked. Only trades with a verified bank account can be paid.</span>
          </div>
          <div className="bl-table-wrap">
            {loading ? <div className="bl-empty">Loading…</div>
              : error ? <div className="bl-empty bl-err">{error}</div>
                : !candidates.length ? <div className="bl-empty">No approved invoices waiting to be paid.</div>
                  : (
                    <table className="bl-table">
                      <thead>
                        <tr>
                          <th style={{ width: 28 }} />
                          <th>Trade</th>
                          <th>Job</th>
                          <th>Invoice</th>
                          <th className="bl-r">To pay</th>
                          <th>Pay by</th>
                          <th>Can it be paid?</th>
                        </tr>
                      </thead>
                      <tbody>
                        {candidates.map(c => (
                          <tr key={c.id} onClick={() => !c.problem && setPicked(s => { const n = new Set(s); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n })}>
                            <td><input type="checkbox" disabled={!!c.problem} checked={picked.has(c.id)} readOnly /></td>
                            <td><div className="bl-strong">{c.trade_name ?? c.supplier_name ?? '—'}</div><div className="bl-muted">{BILL_KIND_LABELS[c.kind]}</div></td>
                            <td>{c.job_number ? <><div className="bl-mono">{c.job_number}</div><div className="bl-muted bl-clip">{c.address}</div></> : <span className="bl-muted">—</span>}</td>
                            <td>{c.invoice_number ?? '—'}</td>
                            <td className="bl-r bl-strong">{fmtMoney(payableAmount(c))}</td>
                            <td className={c.days_left != null && c.days_left < 0 ? 'bl-bad' : ''}>{fmtDate(c.pay_by)}{!c.due && <div className="bl-muted">not due yet</div>}</td>
                            <td>{c.problem ? <span className="bl-chip bl-chip-block">{c.problem}</span> : <span className="bl-ok">✓ Ready</span>}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
          </div>
          <div className="pr-row" style={{ marginTop: 12, marginBottom: 0 }}>
            <button className="bl-btn" disabled={!picked.size || busy} onClick={makeRun}>
              {busy ? 'Making the run…' : picked.size ? `Make a run: ${picked.size} invoice${picked.size === 1 ? '' : 's'}, ${pickedTrades} trade${pickedTrades === 1 ? '' : 's'}, ${fmtMoney(pickedTotal)}` : 'Tick the invoices to pay'}
            </button>
          </div>
        </div>

        <div className="pr-box">
          <h3>Runs</h3>
          <div className="bl-table-wrap">
            {!runs.length ? <div className="bl-empty">No payment runs yet.</div> : (
              <table className="bl-table">
                <thead>
                  <tr><th>Run</th><th>Pay on</th><th className="bl-r">Total</th><th>Trades</th><th>Status</th><th>Remittances</th></tr>
                </thead>
                <tbody>
                  {runs.map(r => (
                    <tr key={r.id} onClick={() => router.push(`/dashboard/bills/runs/${r.id}`)}>
                      <td className="bl-strong">{r.run_number}</td>
                      <td>{fmtDate(r.pay_date)}</td>
                      <td className="bl-r bl-strong">{fmtMoney(r.total)}</td>
                      <td>{r.line_count}</td>
                      <td><span className={`pr-status pr-status-${r.status}`}>{STATUS_LABEL[r.status]}</span>{r.status === 'paid' && r.paid_at ? <div className="bl-muted">{fmtDate(r.paid_at)}</div> : null}</td>
                      <td className="bl-muted">{r.status === 'paid' ? `${r.remittances_sent} of ${r.line_count} sent` : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
