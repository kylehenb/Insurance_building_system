'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import type { JobCosts } from '@/lib/bills/costs'
import type { BillRow } from '@/lib/bills/list'
import { BILL_KIND_LABELS, BILL_STATUS_LABELS } from '@/lib/bills/types'

// Job costs and margin (tech spec §28.7): the Job Budget tab on the desk and
// the Costs section of the phone's job page. Everything is before GST.
// `billBase` says where a bill opens, its id added on: the desk's Bills to
// pay panel, or the phone's bill page.

const money = (v: number | null | undefined) =>
  v == null ? '—' : new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 }).format(v)
const signed = (v: number | null | undefined) => (v == null ? '—' : v < 0 ? `−${money(-v)}` : money(v))

export function JobCostsPanel({ jobId, billBase = '/dashboard/bills?open=' }: { jobId: string; billBase?: string }) {
  const [costs, setCosts] = useState<JobCosts | null>(null)
  const [bills, setBills] = useState<BillRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch(`/api/jobs/${jobId}/costs`)
      .then(async res => {
        const body = await res.json()
        if (!res.ok) throw new Error(body.error ?? 'Could not load the job\'s costs')
        if (!cancelled) { setCosts(body.costs); setBills(body.bills) }
      })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the job\'s costs') })
    return () => { cancelled = true }
  }, [jobId])

  if (error) return <div className="jc-empty">{error}</div>
  if (!costs) return <div className="jc-empty">Loading costs…</div>

  const { money_in: mi, money_out: mo, margin } = costs
  const marginClass = (v: number | null) => (v == null ? '' : v < 0 ? ' bad' : '')

  return (
    <div className="jc">
      <div className="jc-tiles">
        <div className="jc-tile"><span>Quoted (approved)</span><strong>{money(mi.quoted)}</strong></div>
        <div className="jc-tile"><span>Expected cost</span><strong>{money(mo.expected)}</strong></div>
        <div className={`jc-tile${marginClass(margin.expected)}`}>
          <span>Expected margin</span>
          <strong>{signed(margin.expected)}{margin.expected_pct != null ? <em> {margin.expected_pct}%</em> : null}</strong>
        </div>
        <div className={`jc-tile${marginClass(margin.actual)}`}>
          <span>Actual margin so far</span>
          <strong>{signed(margin.actual)}{margin.actual_pct != null ? <em> {margin.actual_pct}%</em> : null}</strong>
        </div>
      </div>

      {costs.over.length > 0 && (
        <div className="jc-warn">
          Over allocation: {costs.over.map(o => `${o.trade_name ?? o.work_order_ref ?? 'a work order'} by ${money(o.by)}`).join(', ')}
        </div>
      )}
      {costs.waiting_approval > 0 && (
        <div className="jc-note">{costs.waiting_approval} trade invoice{costs.waiting_approval === 1 ? '' : 's'} on this job waiting for approval.</div>
      )}

      <section className="jc-sec">
        <h3>Money in</h3>
        <div className="jc-rows">
          <div><span>Approved quote</span><b>{money(mi.quoted)}</b></div>
          <div><span>Invoiced to the insurer</span><b>{money(mi.invoiced)}</b></div>
          <div><span>Paid</span><b>{money(mi.paid)}</b></div>
          {mi.draft > 0 && <div><span>Draft invoices</span><b>{money(mi.draft)}</b></div>}
        </div>
      </section>

      <section className="jc-sec">
        <h3>Money out</h3>
        <div className="jc-wo">
          <div className="jc-wo-row jc-wo-head"><span>Work order</span><span>Allocated</span><span>Invoiced</span><span>Paid</span><span>Left</span></div>
          {costs.work_orders.length === 0 && <div className="jc-wo-row"><span className="jc-muted">No work orders yet</span></div>}
          {costs.work_orders.map(w => (
            <div key={w.work_order_id} className="jc-wo-row">
              <span>
                <b>{w.trade_name ?? 'Trade'}</b>
                <small>{w.work_order_ref ?? ''}{w.final_in ? ' · final in' : w.bill_count ? ` · ${w.bill_count} invoice${w.bill_count === 1 ? '' : 's'}` : ''}</small>
              </span>
              <span data-l="Allocated">{money(w.allocation)}</span>
              <span data-l="Invoiced">{money(w.invoiced)}</span>
              <span data-l="Paid">{money(w.paid)}</span>
              <span data-l="Left" className={w.difference != null && w.difference < 0 ? 'bad' : ''}>{signed(w.difference)}</span>
            </div>
          ))}
          {costs.other_bills.count > 0 && (
            <div className="jc-wo-row">
              <span><b>Suppliers & other</b><small>{costs.other_bills.count} bill{costs.other_bills.count === 1 ? '' : 's'}, no work order</small></span>
              <span data-l="Allocated">—</span>
              <span data-l="Invoiced">{money(costs.other_bills.invoiced)}</span>
              <span data-l="Paid">{money(costs.other_bills.paid)}</span>
              <span data-l="Left">—</span>
            </div>
          )}
          <div className="jc-wo-row jc-wo-total">
            <span><b>Total</b></span>
            <span data-l="Allocated">{money(mo.allocated)}</span>
            <span data-l="Invoiced">{money(mo.invoiced)}</span>
            <span data-l="Paid">{money(mo.paid)}</span>
            <span data-l="Left">{mo.allocated ? signed(mo.allocated - mo.invoiced + costs.other_bills.invoiced) : '—'}</span>
          </div>
        </div>
      </section>

      {bills && bills.length > 0 && (
        <section className="jc-sec">
          <h3>Trade & supplier invoices</h3>
          <div className="jc-bills">
            {bills.map(b => (
              <Link key={b.id} href={`${billBase}${b.id}`} className="jc-bill">
                <span>
                  <b>{b.trade_name ?? b.supplier_name ?? 'Unknown'}</b>
                  <small>{b.invoice_number ? `#${b.invoice_number} · ` : ''}{BILL_KIND_LABELS[b.kind]} · {BILL_STATUS_LABELS[b.status]}{b.on_hold ? ' · on hold' : ''}</small>
                </span>
                <b>{money(b.amount_to_pay ?? b.amount_inc_gst)}</b>
              </Link>
            ))}
          </div>
        </section>
      )}
      <p className="jc-foot">All amounts before GST except invoice amounts in the list. Expected cost counts each work order at its allocation, or what&apos;s been invoiced if that&apos;s more.</p>
      <style>{JC_CSS}</style>
    </div>
  )
}

const JC_CSS = `
  .jc { font-family: 'DM Sans', sans-serif; color: var(--ink); display: flex; flex-direction: column; gap: 14px; }
  .jc-empty { padding: 40px 16px; text-align: center; font-size: 13px; color: var(--subtle); }
  .jc-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
  .jc-tile { background: var(--paper); border: 1px solid var(--line); border-radius: 8px; padding: 10px 14px; display: flex; flex-direction: column; gap: 2px; }
  .jc-tile span { font-size: 11px; font-weight: 600; color: var(--subtle); }
  .jc-tile strong { font-size: 18px; }
  .jc-tile em { font-style: normal; font-size: 12px; color: var(--subtle); font-weight: 600; }
  .jc-tile.bad strong { color: #b3261e; }
  .jc-warn { background: #fdecea; color: #8c1d18; border-radius: 8px; padding: 10px 14px; font-size: 13px; }
  .jc-note { background: var(--surface-3); border-radius: 8px; padding: 10px 14px; font-size: 13px; }
  .jc-sec { background: var(--paper); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
  .jc-sec h3 { margin: 0 0 8px; font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; color: var(--subtle); }
  .jc-rows > div { display: flex; justify-content: space-between; padding: 6px 0; font-size: 14px; border-bottom: 0.5px solid var(--line-faint); }
  .jc-rows > div:last-child { border-bottom: none; }
  .jc-wo-row { display: grid; grid-template-columns: 2fr 1fr 1fr 1fr 1fr; gap: 8px; align-items: center; padding: 8px 0; font-size: 13.5px; border-bottom: 0.5px solid var(--line-faint); }
  .jc-wo-row > span:not(:first-child) { text-align: right; }
  .jc-wo-row small { display: block; font-size: 11.5px; color: var(--subtle); }
  .jc-wo-head { font-size: 11px; font-weight: 600; color: var(--subtle); }
  .jc-wo-total { border-bottom: none; font-weight: 700; }
  .jc-wo-row .bad { color: #b3261e; font-weight: 600; }
  .jc-muted { color: var(--subtle); }
  .jc-bills { display: flex; flex-direction: column; }
  .jc-bill { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 9px 0; border-bottom: 0.5px solid var(--line-faint); text-decoration: none; color: inherit; font-size: 14px; }
  .jc-bill:last-child { border-bottom: none; }
  .jc-bill small { display: block; font-size: 12px; color: var(--subtle); }
  .jc-foot { font-size: 11.5px; color: var(--subtle); margin: 0; }
  @media (max-width: 640px) {
    .jc-wo-head { display: none; }
    .jc-wo-row { grid-template-columns: 1fr 1fr; row-gap: 2px; }
    .jc-wo-row > span:first-child { grid-column: 1 / -1; }
    .jc-wo-row > span:not(:first-child) { text-align: left; font-size: 13px; }
    .jc-wo-row > span[data-l]::before { content: attr(data-l) ': '; color: var(--subtle); font-size: 12px; }
  }
`
