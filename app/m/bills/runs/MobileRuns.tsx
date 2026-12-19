'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { payableAmount } from '@/lib/bills/types'
import type { Candidate, PaymentRun } from '@/lib/bills/runs'

// The phone's payment runs: the pay day, what's due (ticked) and what can't
// be paid and why, "Make a run", then the runs. Settings stay on the full site.

type RunRow = PaymentRun & { line_count: number; remittances_sent: number }

const money = (v: number | null | undefined) => (v == null ? '—' : new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(Number(v)))
const date = (s: string | null | undefined) => (s ? new Date(`${s.slice(0, 10)}T00:00:00`).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }) : '—')
const STATUS: Record<PaymentRun['status'], string> = { draft: 'File not downloaded', exported: 'Not marked paid', paid: 'Paid', cancelled: 'Cancelled' }

export function MobileRuns() {
  const router = useRouter()
  const [payDate, setPayDate] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Perth' }))
  const [runs, setRuns] = useState<RunRow[]>([])
  const [candidates, setCandidates] = useState<Candidate[]>([])
  const [settingsSaved, setSettingsSaved] = useState(true)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let gone = false
    fetch(`/api/bills/runs?payDate=${payDate}`)
      .then(async res => ({ ok: res.ok, j: await res.json().catch(() => ({})) }))
      .then(({ ok, j }) => {
        if (gone) return
        setLoading(false)
        if (!ok) { setError(j.error ?? 'The payment runs couldn\'t be loaded.'); return }
        setError(null)
        setRuns(j.runs)
        setCandidates(j.candidates)
        setSettingsSaved(j.settingsSaved)
        setPicked(new Set((j.candidates as Candidate[]).filter(c => c.due && !c.problem).map(c => c.id)))
      })
    return () => { gone = true }
  }, [payDate])

  const total = useMemo(() => candidates.filter(c => picked.has(c.id)).reduce((s, c) => s + payableAmount(c), 0), [candidates, picked])

  async function make() {
    if (!picked.size || !confirm(`Make a payment run of ${picked.size} invoice${picked.size === 1 ? '' : 's'}, ${money(total)}, to pay ${date(payDate)}?`)) return
    setBusy(true)
    const res = await fetch('/api/bills/runs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payDate, billIds: [...picked] }) })
    const j = await res.json().catch(() => ({}))
    if (!res.ok) { setBusy(false); setError(j.error ?? 'The run couldn\'t be made.'); return }
    router.push(`/m/bills/runs/${j.run.id}`)
  }

  const open = runs.filter(r => r.status === 'draft' || r.status === 'exported')
  const past = runs.filter(r => r.status === 'paid' || r.status === 'cancelled').slice(0, 15)

  return (
    <>
      {!settingsSaved && (
        <div className="mp-card" style={{ background: '#fff4e0' }}>
          The NAB payment settings aren&apos;t filled in yet — a run can be made, but its ABA file needs them.{' '}
          <Link href="/dashboard/bills/runs?desktop=1">Fill them in on the full site</Link>.
        </div>
      )}
      {error && <div className="mp-card mp-err">{error}</div>}

      {open.length > 0 && (
        <>
          <div className="mp-section">Open</div>
          <div className="mp-list">
            {open.map(r => (
              <Link key={r.id} href={`/m/bills/runs/${r.id}`} className="mp-row">
                <div className="mp-row-main">
                  <div className="mp-row-title">Run {r.run_number}</div>
                  <div className="mp-row-sub">{r.line_count} trade{r.line_count === 1 ? '' : 's'} · pay {date(r.pay_date)}</div>
                  <span className="mp-chip warn">{STATUS[r.status]}</span>
                </div>
                <div className="mp-row-end">{money(r.total)}</div>
                <span className="mp-chev">›</span>
              </Link>
            ))}
          </div>
        </>
      )}

      <div className="mp-section">New run</div>
      <div className="mp-card">
        <div className="mp-kv">
          <span>Pay on</span>
          <span><input type="date" value={payDate} onChange={e => { if (e.target.value) { setLoading(true); setPayDate(e.target.value) } }} style={{ border: 'none', background: 'none', textAlign: 'right' }} /></span>
        </div>
        <div className="mp-note">Due by then, and every deposit, are ticked. Only trades with a verified bank account can be paid.</div>
      </div>
      {loading ? <div className="mp-empty">Loading…</div> : !candidates.length ? <div className="mp-empty">No approved invoices waiting to be paid.</div> : (
        <div className="mp-list">
          {candidates.map(c => (
            <label key={c.id} className="mp-row" style={c.problem ? { opacity: 0.7 } : undefined}>
              <input type="checkbox" disabled={!!c.problem} checked={picked.has(c.id)} style={{ width: 22, height: 22 }}
                onChange={e => setPicked(s => { const n = new Set(s); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n })} />
              <div className="mp-row-main">
                <div className="mp-row-title">{c.trade_name ?? c.supplier_name ?? 'Unknown'}</div>
                <div className="mp-row-sub">{c.invoice_number ? `#${c.invoice_number}` : 'No number'}{c.job_number ? ` · ${c.job_number}` : ''}</div>
                {c.problem && <span className="mp-chip block">{c.problem}</span>}
              </div>
              <div className="mp-row-end">{money(payableAmount(c))}<small>{c.due ? `by ${date(c.pay_by)}` : 'not due yet'}</small></div>
            </label>
          ))}
        </div>
      )}
      <button className="mp-btn primary" style={{ width: '100%' }} disabled={!picked.size || busy} onClick={make}>
        {busy ? 'Making the run…' : picked.size ? `Make a run · ${picked.size} invoice${picked.size === 1 ? '' : 's'} · ${money(total)}` : 'Tick the invoices to pay'}
      </button>

      {past.length > 0 && (
        <>
          <div className="mp-section">Past runs</div>
          <div className="mp-list">
            {past.map(r => (
              <Link key={r.id} href={`/m/bills/runs/${r.id}`} className="mp-row">
                <div className="mp-row-main">
                  <div className="mp-row-title">Run {r.run_number}</div>
                  <div className="mp-row-sub">{r.status === 'paid' ? `Paid ${date(r.paid_at)} · remittances ${r.remittances_sent}/${r.line_count}` : 'Cancelled'}</div>
                </div>
                <div className="mp-row-end">{money(r.total)}</div>
                <span className="mp-chev">›</span>
              </Link>
            ))}
          </div>
        </>
      )}
    </>
  )
}
