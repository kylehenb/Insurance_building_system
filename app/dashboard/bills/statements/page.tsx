'use client'

import { Fragment, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import type { StatementResult, SupplierStatement } from '@/lib/bills/statements'
import { billStyles, fmtDate, fmtMoney } from '../ui'

// Supplier and trade statements (tech spec §28.11): each statement that came
// by email (or was added here), checked against the invoices on record —
// ones never received, amounts that differ, declined or paid ones still shown
// owing, and unpaid ones they don't list. Anything to chase is also a to-do.

const STATUS_LABEL: Record<StatementResult['status'], string> = {
  missing: 'Never received', amount_differs: 'Amount differs', declined_listed: 'Declined, still owing', paid_listed: 'Paid, still owing',
  not_on_statement: 'Not on their statement', ok: 'Matches',
}
const STATUS_CHIP: Record<StatementResult['status'], string> = {
  missing: 'bl-chip-block', amount_differs: 'bl-chip-block', declined_listed: 'bl-chip-warn', paid_listed: 'bl-chip-warn', not_on_statement: 'bl-chip-warn', ok: 'bl-chip-info',
}

function Detail({ id, onChanged }: { id: string; onChanged: () => void }) {
  const [data, setData] = useState<{ statement: SupplierStatement; pdfUrl: string | null } | null>(null)
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    let gone = false
    fetch(`/api/bills/statements/${id}`).then(r => r.json()).then(j => { if (!gone && j.statement) setData(j) })
    return () => { gone = true }
  }, [id, version])
  if (!data) return <div className="bl-muted" style={{ padding: 12 }}>Loading…</div>
  const s = data.statement
  const results = [...s.results].sort((a, b) => Number(a.status === 'ok') - Number(b.status === 'ok'))
  async function act(action: string) {
    setBusy(true)
    const res = await fetch(`/api/bills/statements/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) })
    setBusy(false)
    if (!res.ok) { alert((await res.json().catch(() => ({}))).error ?? 'That didn\'t work.'); return }
    setVersion(v => v + 1)
    onChanged()
  }
  return (
    <div style={{ padding: '6px 12px 14px' }}>
      <div className="bp-actions" style={{ marginBottom: 10 }}>
        {data.pdfUrl && <a className="bl-btn bl-btn-ghost" href={data.pdfUrl} target="_blank" rel="noreferrer">Open the PDF</a>}
        <button className="bl-btn bl-btn-ghost" disabled={busy} onClick={() => act('recheck')}>Compare again</button>
        {s.status === 'to_review'
          ? <button className="bl-btn bl-btn-ok" disabled={busy} onClick={() => act('reviewed')}>Mark as checked</button>
          : <button className="bl-btn bl-btn-ghost" disabled={busy} onClick={() => act('to_review')}>Put back to check</button>}
        {s.todo_card_id && <span className="bl-muted">A to-do to chase this is on your list.</span>}
        {s.read_status === 'failed' && <span className="bl-err">It couldn&apos;t be read — open the PDF and check it by hand.</span>}
      </div>
      {!results.length ? <div className="bl-muted">No invoices listed on it.</div> : (
        <table className="bl-table">
          <thead><tr><th>Invoice</th><th>Date</th><th className="bl-r">Their amount</th><th className="bl-r">IRC&apos;s</th><th>Result</th><th /></tr></thead>
          <tbody>
            {results.map((r, i) => (
              <tr key={`${r.number}-${i}`} style={{ cursor: 'default' }}>
                <td className="bl-strong">{r.number ?? '—'}</td>
                <td>{fmtDate(r.date)}</td>
                <td className="bl-r">{fmtMoney(r.their_amount)}</td>
                <td className="bl-r">{fmtMoney(r.our_amount)}</td>
                <td><span className={`bl-chip ${STATUS_CHIP[r.status]}`} title={r.message}>{STATUS_LABEL[r.status]}</span>{r.status !== 'ok' && <div className="bl-muted">{r.message}</div>}</td>
                <td>{r.bill_id && <Link href={`/dashboard/bills?open=${r.bill_id}`}>Open</Link>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

export default function StatementsPage() {
  const [status, setStatus] = useState<'to_review' | 'reviewed' | 'all'>('to_review')
  const [rows, setRows] = useState<SupplierStatement[] | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [version, setVersion] = useState(0)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let gone = false
    fetch(`/api/bills/statements?status=${status}`).then(r => r.json()).then(j => { if (!gone) setRows(j.statements ?? []) })
    return () => { gone = true }
  }, [status, version])

  async function upload(file: File) {
    setBusy('Reading the statement…')
    const form = new FormData()
    form.append('file', file)
    const res = await fetch('/api/bills/statements/upload', { method: 'POST', body: form })
    const j = await res.json().catch(() => ({}))
    setBusy(null)
    if (fileRef.current) fileRef.current.value = ''
    if (!res.ok) { alert(j.error ?? 'It couldn\'t be added.'); return }
    setStatus('all')
    setOpen(j.statement.id)
    setVersion(v => v + 1)
  }

  return (
    <>
      <style>{billStyles}</style>
      <div className="bl-page">
        <div className="bl-header">
          <span className="bl-title">Statements</span>
          <span className="bl-sub">Supplier and trade statements checked against the invoices on record</span>
          <span style={{ flex: 1 }} />
          {busy && <span className="bl-muted">{busy}</span>}
          <Link href="/dashboard/bills" className="bl-btn bl-btn-ghost">Bills to pay</Link>
          <input ref={fileRef} type="file" accept="application/pdf" style={{ display: 'none' }} onChange={e => { const f = e.target.files?.[0]; if (f) void upload(f) }} />
          <button className="bl-btn" disabled={!!busy} onClick={() => fileRef.current?.click()}>Add a statement</button>
        </div>
        <div className="bl-tabs">
          {(['to_review', 'reviewed', 'all'] as const).map(k => (
            <button key={k} className={`bl-tab${status === k ? ' active' : ''}`} onClick={() => setStatus(k)}>{k === 'to_review' ? 'To check' : k === 'reviewed' ? 'Checked' : 'All'}</button>
          ))}
        </div>
        <div className="bl-table-wrap">
          {!rows ? <div className="bl-empty">Loading…</div> : !rows.length ? <div className="bl-empty">{status === 'to_review' ? 'Nothing to check. Statements that come by email are read and checked by themselves.' : 'None yet.'}</div> : (
            <table className="bl-table">
              <thead><tr><th>From</th><th>Statement date</th><th className="bl-r">Balance</th><th>Result</th><th>Received</th></tr></thead>
              <tbody>
                {rows.map(s => (
                  <Fragment key={s.id}>
                    <tr onClick={() => setOpen(open === s.id ? null : s.id)}>
                      <td className="bl-strong">{s.supplier_name ?? s.from_email ?? '—'}</td>
                      <td>{fmtDate(s.statement_date)}</td>
                      <td className="bl-r">{fmtMoney(s.closing_balance)}</td>
                      <td>{s.read_status === 'failed' ? <span className="bl-chip bl-chip-block">Couldn&apos;t be read</span> : s.problem_count ? <span className="bl-chip bl-chip-warn">{s.problem_count} to look at</span> : <span className="bl-ok">✓ All match</span>}</td>
                      <td className="bl-muted">{fmtDate(s.created_at)}</td>
                    </tr>
                    {open === s.id && <tr><td colSpan={5} style={{ padding: 0, background: 'var(--surface-4)' }}><Detail id={s.id} onChanged={() => setVersion(v => v + 1)} /></td></tr>}
                  </Fragment>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </>
  )
}
