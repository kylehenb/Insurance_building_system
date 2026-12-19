'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import type { StatementResult, SupplierStatement } from '@/lib/bills/statements'

// The phone's statement: what didn't match first, the PDF, compare again,
// mark as checked (/api/bills/statements/[id]).

const money = (v: number | null | undefined) => (v == null ? '—' : new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(Number(v)))
const LABEL: Record<StatementResult['status'], string> = {
  missing: 'Never received', amount_differs: 'Amount differs', declined_listed: 'Declined, still owing', paid_listed: 'Paid, still owing', not_on_statement: 'Not on their statement', ok: 'Matches',
}

export function MobileStatement({ id }: { id: string }) {
  const [data, setData] = useState<{ statement: SupplierStatement; pdfUrl: string | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(0)

  useEffect(() => {
    let gone = false
    fetch(`/api/bills/statements/${id}`)
      .then(async res => ({ ok: res.ok, j: await res.json().catch(() => ({})) }))
      .then(({ ok, j }) => { if (gone) return; if (ok) setData(j); else setError(j.error ?? 'Couldn\'t load.') })
    return () => { gone = true }
  }, [id, version])

  async function act(action: string) {
    setBusy(true)
    const res = await fetch(`/api/bills/statements/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) })
    setBusy(false)
    if (!res.ok) { setError((await res.json().catch(() => ({}))).error ?? 'That didn\'t work.'); return }
    setVersion(v => v + 1)
  }

  if (error) return <div className="mp-empty mp-err">{error}</div>
  if (!data) return <div className="mp-empty">Loading…</div>
  const s = data.statement
  const problems = s.results.filter(r => r.status !== 'ok')
  const ok = s.results.filter(r => r.status === 'ok')
  return (
    <>
      <div className="mp-card">
        <div style={{ fontSize: 18, fontWeight: 700 }}>{s.supplier_name ?? s.from_email ?? 'A supplier'}</div>
        <div className="mp-kv"><span>Statement date</span><span>{s.statement_date ?? '—'}</span></div>
        <div className="mp-kv"><span>Balance they show</span><span>{money(s.closing_balance)}</span></div>
        {s.todo_card_id && <div className="mp-note">A to-do to chase this is on your list.</div>}
        {s.read_status === 'failed' && <div className="mp-note mp-err">It couldn&apos;t be read — check the PDF by hand.</div>}
      </div>
      <div className="mp-btns" style={{ marginBottom: 12 }}>
        {data.pdfUrl && <a className="mp-btn" href={data.pdfUrl} target="_blank" rel="noreferrer">Open the PDF</a>}
        <button className="mp-btn" disabled={busy} onClick={() => act('recheck')}>Compare again</button>
        {s.status === 'to_review'
          ? <button className="mp-btn ok" disabled={busy} onClick={() => act('reviewed')}>Mark as checked</button>
          : <button className="mp-btn" disabled={busy} onClick={() => act('to_review')}>Put back to check</button>}
      </div>
      {problems.length > 0 && (
        <>
          <div className="mp-section">To look at</div>
          <div className="mp-list">
            {problems.map((r, i) => (
              <div key={i} className="mp-row" style={{ alignItems: 'flex-start' }}>
                <div className="mp-row-main">
                  <div className="mp-row-title">{r.number ? `#${r.number}` : 'No number'} <span className={`mp-chip ${r.status === 'missing' || r.status === 'amount_differs' ? 'block' : 'warn'}`}>{LABEL[r.status]}</span></div>
                  <div className="mp-row-sub">{r.message}</div>
                  {r.bill_id && <Link href={`/m/bills/${r.bill_id}`} className="mp-row-sub">Open IRC&apos;s copy ›</Link>}
                </div>
                <div className="mp-row-end">{money(r.their_amount ?? r.our_amount)}</div>
              </div>
            ))}
          </div>
        </>
      )}
      {ok.length > 0 && (
        <>
          <div className="mp-section">Matching ({ok.length})</div>
          <div className="mp-list">
            {ok.map((r, i) => (
              <div key={i} className="mp-row"><div className="mp-row-main"><div className="mp-row-title">#{r.number}</div><div className="mp-row-sub">{r.bill_status === 'paid' ? 'Paid' : r.bill_status === 'approved' ? 'Approved' : 'Waiting for approval'}</div></div><div className="mp-row-end">{money(r.their_amount)}</div></div>
            ))}
          </div>
        </>
      )}
    </>
  )
}
