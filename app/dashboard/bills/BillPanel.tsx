'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  ACKNOWLEDGE_FLAGS, BILL_KIND_LABELS, BILL_KINDS, BILL_STATUS_LABELS, DECLINE_REASONS, OVER_ALLOCATION_LABELS, OVER_ALLOCATION_REASONS,
  payableAmount, type BillSupport, type OverAllocationReason,
} from '@/lib/bills/types'
import type { BillDetail } from '@/lib/bills/list'
import { bankForBsb, formatBsb } from '@/lib/bills/bank'
import { fmtDate, fmtMoney } from './ui'

// One bill beside its PDF: the checks, where it's matched, the allocation,
// what on the job agreed to more (when it's over), what was read (editable),
// the bank details, and the decision.

type Detail = BillDetail & { showBank: boolean }

const FIELDS: { key: string; label: string; type: 'text' | 'money' | 'date' | 'kind' | 'long'; half?: boolean }[] = [
  { key: 'kind', label: 'Kind', type: 'kind', half: true },
  { key: 'invoice_number', label: 'Invoice number', type: 'text', half: true },
  { key: 'supplier_name', label: 'From (as on the invoice)', type: 'text', half: true },
  { key: 'abn', label: 'ABN', type: 'text', half: true },
  { key: 'invoice_date', label: 'Invoice date', type: 'date', half: true },
  { key: 'stated_due_date', label: 'Due date on invoice (information only)', type: 'date', half: true },
  { key: 'amount_ex_gst', label: 'Amount ex GST', type: 'money', half: true },
  { key: 'gst', label: 'GST', type: 'money', half: true },
  { key: 'amount_inc_gst', label: 'Total inc GST', type: 'money', half: true },
  { key: 'amount_to_pay', label: 'Amount to pay (if different)', type: 'money', half: true },
  { key: 'bank_bsb', label: 'BSB on invoice', type: 'text', half: true },
  { key: 'bank_account_number', label: 'Account on invoice', type: 'text', half: true },
  { key: 'bank_account_name', label: 'Account name on invoice', type: 'text', half: true },
  { key: 'description', label: 'Description', type: 'long' },
]

async function post(billId: string, body: Record<string, unknown>) {
  const res = await fetch(`/api/bills/${billId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error ?? 'That didn\'t work.')
  return json
}

export function BillPanel({ billId, onClose, onChanged }: { billId: string; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [edits, setEdits] = useState<Record<string, string>>({})
  const [support, setSupport] = useState<BillSupport | null>(null)
  const [supportLoading, setSupportLoading] = useState(false)
  const [mode, setMode] = useState<null | 'approve' | 'decline' | 'match'>(null)
  const [overReason, setOverReason] = useState<OverAllocationReason | ''>('')
  const [acks, setAcks] = useState<Set<string>>(new Set())
  const [note, setNote] = useState('')
  const [declineReason, setDeclineReason] = useState<string>(DECLINE_REASONS[0])
  const [draft, setDraft] = useState<string | null>(null)
  const [matchChoice, setMatchChoice] = useState('')
  const [jobNumber, setJobNumber] = useState('')

  const load = useCallback(async () => {
    setError(null)
    const res = await fetch(`/api/bills/${billId}`)
    const json = await res.json()
    if (!res.ok) { setError(json.error ?? 'It couldn\'t be loaded.'); return }
    setDetail(json)
    setEdits({})
    setSupport(json.bill.support ?? null)
  }, [billId])

  useEffect(() => { load() }, [load])

  const bill = detail?.bill
  const over = bill?.flags.find(f => f.code === 'over_allocation')

  // An invoice over its allocation: look on the job for anything that agreed to more
  useEffect(() => {
    if (!bill || !over || bill.support || supportLoading || support) return
    setSupportLoading(true)
    post(bill.id, { action: 'support' }).then(j => setSupport(j.support)).catch(() => null).finally(() => setSupportLoading(false))
  }, [bill, over, support, supportLoading])

  const run = async (body: Record<string, unknown>, after?: (json: Record<string, unknown>) => void) => {
    if (!bill) return
    setBusy(true)
    setError(null)
    try {
      const json = await post(bill.id, body)
      after?.(json)
      await load()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const value = (key: string): string => {
    if (key in edits) return edits[key]
    const v = (bill as unknown as Record<string, unknown> | undefined)?.[key]
    return v == null ? '' : String(v)
  }
  const dirty = Object.keys(edits).length > 0

  const choices = useMemo(() => {
    if (!detail) return []
    const seen = new Set<string>()
    const out: { value: string; label: string }[] = []
    for (const c of detail.bill.match_candidates ?? []) {
      const v = `${c.job_id}|${c.work_order_id ?? ''}`
      if (seen.has(v)) continue
      seen.add(v)
      out.push({ value: v, label: `${c.job_number ?? 'Job'} · ${c.work_order_ref ?? 'no work order'} · ${c.trade_name ?? ''} — ${c.address ?? ''} (${c.reason})` })
    }
    for (const w of detail.workOrderChoices) {
      const v = `${w.job_id}|${w.id}`
      if (seen.has(v)) continue
      seen.add(v)
      out.push({ value: v, label: `${w.job_number ?? 'Job'} · ${w.work_order_ref ?? 'work order'} · ${w.trade_name ?? ''} — ${w.address ?? ''}${w.status ? ` (${w.status.replace(/_/g, ' ')})` : ''}` })
    }
    return out
  }, [detail])

  if (!detail || !bill) {
    return (
      <>
        <div className="bp-scrim" onClick={onClose} />
        <div className="bp"><div className="bp-side">{error ? <div className="bl-err">{error}</div> : <div className="bl-muted">Loading…</div>}</div></div>
      </>
    )
  }

  const isImage = /\.(jpe?g|png|gif|webp)$/i.test(bill.pdf_filename ?? '')
  const alloc = bill.allocation
  const needAcks = bill.flags.filter(f => ACKNOWLEDGE_FLAGS.includes(f.code))
  const decided = bill.status === 'approved' || bill.status === 'rejected'

  return (
    <>
      <div className="bp-scrim" onClick={onClose} />
      <div className="bp" role="dialog" aria-label="Invoice">
        <div className="bp-pdf">
          {detail.pdfUrl
            ? (isImage ? <img src={detail.pdfUrl} alt={bill.pdf_filename ?? 'Invoice'} /> : <iframe src={detail.pdfUrl} title="Invoice PDF" />)
            : <div className="bl-empty">No file</div>}
          {detail.pdfUrl && <a className="bl-muted" style={{ padding: 8 }} href={detail.pdfUrl} target="_blank" rel="noreferrer">Open {bill.pdf_filename ?? 'the file'} in a new tab</a>}
        </div>

        <div className="bp-side">
          <div className="bp-top">
            <div>
              <div className="bp-h">{bill.trade_name ?? bill.supplier_name ?? bill.from_email ?? 'Unknown sender'}</div>
              <div className="bl-muted">
                {BILL_KIND_LABELS[bill.kind]} · {bill.invoice_number ? `Invoice ${bill.invoice_number}` : 'no invoice number'} · received {fmtDate(bill.received_at)}
                {bill.from_email ? ` from ${bill.from_email}` : ''}
              </div>
            </div>
            <span className={`bp-status bp-status-${bill.status}`}>{BILL_STATUS_LABELS[bill.status]}{bill.on_hold ? ' · on hold' : ''}</span>
            <button className="bp-x" onClick={onClose} aria-label="Close">×</button>
          </div>

          <div className="bp-kv"><span>To pay</span><strong>{fmtMoney(payableAmount(bill))} inc GST</strong></div>
          {bill.status !== 'paid' && bill.status !== 'rejected' && (
            <div className="bp-kv"><span>Pay by</span><span>{fmtDate(bill.pay_by)}{bill.kind === 'deposit' ? ' (deposit — straight away)' : ' (14 days from arriving)'}</span></div>
          )}
          {bill.stated_due_date && <div className="bp-kv"><span>Due date on invoice</span><span className="bl-muted">{fmtDate(bill.stated_due_date)}</span></div>}

          {error && <div className="bp-flag bp-flag-block" style={{ marginTop: 10 }}>{error}</div>}

          {/* Checks */}
          <div className="bp-sec">
            <h4>Checks</h4>
            {bill.flags.length === 0 && <div className="bl-ok">✓ Everything checks out against the work order.</div>}
            {bill.flags.map(f => <div key={f.code} className={`bp-flag bp-flag-${f.severity}`}>{f.message}</div>)}
          </div>

          {/* Over allocation: what on the job agreed to more */}
          {over && (
            <div className="bp-sec">
              <h4>Anything on the job agreeing to more?</h4>
              {supportLoading && <div className="bl-muted">Looking through the job&apos;s emails, notes and quotes…</div>}
              {support && (
                <>
                  <div className={`bp-flag ${support.found ? 'bp-flag-info' : 'bp-flag-warn'}`}>{support.summary}</div>
                  {support.items.map((i, n) => (
                    <div key={n} className="bp-quote">
                      “{i.quote}”
                      <small>{i.source === 'email' ? `Email${i.from ? ` from ${i.from}` : ''}` : i.source === 'note' ? 'Job note' : i.source === 'quote' ? 'Quote' : 'Work order'}{i.date ? `, ${fmtDate(i.date)}` : ''}{i.why ? ` — ${i.why}` : ''}</small>
                    </div>
                  ))}
                  <div className="bl-muted" style={{ marginTop: 4 }}>
                    Looked at {support.looked_at.emails} emails, {support.looked_at.notes} notes and {support.looked_at.quotes} quotes.{' '}
                    {bill.job_id && <Link href={`/dashboard/jobs/${bill.job_id}`} target="_blank">Open the job</Link>}{' · '}
                    <button className="bl-btn bl-btn-ghost" style={{ padding: '2px 8px', fontSize: 11 }} disabled={supportLoading}
                      onClick={() => { setSupportLoading(true); post(bill.id, { action: 'support', refresh: true }).then(j => setSupport(j.support)).catch(() => null).finally(() => setSupportLoading(false)) }}>Look again</button>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Job and work order */}
          <div className="bp-sec">
            <h4>Job and work order</h4>
            {bill.job_id ? (
              <>
                <div className="bp-kv"><span>Job</span><span><Link href={`/dashboard/jobs/${bill.job_id}`} target="_blank" className="bl-mono">{bill.job_number}</Link> {bill.address}</span></div>
                <div className="bp-kv"><span>Work order</span><span>{bill.work_order_ref ? `${bill.work_order_ref}${bill.work_order_trade ? ` · ${bill.work_order_trade}` : ''}` : 'None'}</span></div>
                {bill.match_source && bill.match_source !== 'manual' && <div className="bl-muted">Matched by {({ work_order_ref: 'the work order number on it', job_ref: 'the job or claim number on it', thread: 'the email thread', address: 'the site address', only_work_order: 'the trade\'s only open work order' } as Record<string, string>)[bill.match_source] ?? bill.match_source}.</div>}
              </>
            ) : <div className="bp-flag bp-flag-warn">Not matched to a job yet{bill.match_candidates.length ? ' — pick one below' : ''}.</div>}
            {bill.status !== 'paid' && (mode === 'match' || !bill.job_id ? (
              <div className="bp-box">
                {choices.length > 0 && (
                  <div className="bp-field">
                    <label>Pick the work order</label>
                    <select value={matchChoice} onChange={e => setMatchChoice(e.target.value)}>
                      <option value="">Choose…</option>
                      {choices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
                    </select>
                  </div>
                )}
                <div className="bp-field" style={{ marginTop: 8 }}>
                  <label>…or type a job number (a supplier&apos;s bill, or no work order)</label>
                  <input value={jobNumber} placeholder="IRC1234" onChange={e => setJobNumber(e.target.value)} />
                </div>
                <div className="bp-actions" style={{ marginTop: 8 }}>
                  <button className="bl-btn" disabled={busy || (!matchChoice && !jobNumber.trim())} onClick={() => {
                    const [jobId, workOrderId] = matchChoice.split('|')
                    run(matchChoice ? { action: 'match', jobId, workOrderId: workOrderId || null } : { action: 'match', jobNumber: jobNumber.trim(), workOrderId: null }, () => { setMode(null); setMatchChoice(''); setJobNumber('') })
                  }}>Save match</button>
                  {bill.job_id && <button className="bl-btn bl-btn-ghost" onClick={() => setMode(null)}>Cancel</button>}
                </div>
              </div>
            ) : <button className="bl-btn bl-btn-ghost" style={{ marginTop: 8 }} onClick={() => setMode('match')}>Change</button>)}
          </div>

          {/* Allocation */}
          {bill.work_order_id && alloc && (
            <div className="bp-sec">
              <h4>Against the allocation (ex GST)</h4>
              <div className="bp-kv"><span>Allocated to the work order</span><span>{fmtMoney(alloc.allocation)}</span></div>
              <div className="bp-kv"><span>Invoiced so far (with this one)</span><span>{fmtMoney(alloc.invoiced)}</span></div>
              <div className="bp-kv"><span>Approved</span><span>{fmtMoney(alloc.approved)}</span></div>
              {alloc.remaining != null && <div className="bp-kv"><span>{alloc.remaining < 0 ? 'Over by' : 'Left'}</span><span className={alloc.remaining < 0 ? 'bl-bad' : ''}>{fmtMoney(Math.abs(alloc.remaining))}</span></div>}
              {detail.siblings.length > 0 && (
                <div style={{ marginTop: 8 }}>
                  <div className="bl-muted">Other invoices on this work order:</div>
                  {detail.siblings.map(s => (
                    <div key={s.id} className="bp-kv"><span>{BILL_KIND_LABELS[s.kind]} {s.invoice_number ?? ''} · {fmtDate(s.received_at)}</span><span>{fmtMoney(payableAmount(s))} · {BILL_STATUS_LABELS[s.status]}</span></div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Bank details */}
          <div className="bp-sec">
            <h4>Bank details</h4>
            <div className="bp-kv"><span>On this invoice</span><span>{bill.bank_bsb ? `${formatBsb(bill.bank_bsb)} ${bill.bank_account_number ?? ''}${bankForBsb(bill.bank_bsb) ? ` (${bankForBsb(bill.bank_bsb)})` : ''}` : 'None printed'}</span></div>
            <div className="bp-kv"><span>Verified for the trade</span><span>{detail.verifiedAccount ? `${detail.verifiedAccount.bsb} ${detail.verifiedAccount.account}${detail.verifiedAccount.bank ? ` (${detail.verifiedAccount.bank})` : ''}` : 'None yet'}</span></div>
            {detail.pendingBankChange && (
              <div className={`bp-flag ${detail.pendingBankChange.is_change ? 'bp-flag-block' : 'bp-flag-info'}`} style={{ marginTop: 6 }}>
                {detail.pendingBankChange.is_change ? 'A CHANGE of account is waiting for approval' : 'New account details are waiting for your approval'}: {detail.pendingBankChange.bsb} {detail.pendingBankChange.account}. <Link href="/dashboard/bills/bank">Review in Bank details</Link>
              </div>
            )}
            {detail.trade?.phone && <div className="bl-muted" style={{ marginTop: 4 }}>Number on file for {detail.trade.business_name}: {detail.trade.phone}</div>}
          </div>

          {/* What was read */}
          <div className="bp-sec">
            <h4>What was read {bill.read_status === 'failed' ? '(couldn\'t read it — fill it in)' : ''}</h4>
            <div className="bp-grid">
              {FIELDS.map(f => (
                <div key={f.key} className="bp-field" style={f.half ? undefined : { gridColumn: '1 / -1' }}>
                  <label>{f.label}</label>
                  {f.type === 'kind' ? (
                    <select value={value(f.key)} disabled={bill.status === 'paid'} onChange={e => setEdits(x => ({ ...x, [f.key]: e.target.value }))}>
                      {BILL_KINDS.map(k => <option key={k} value={k}>{BILL_KIND_LABELS[k]}</option>)}
                    </select>
                  ) : f.type === 'long' ? (
                    <textarea rows={2} value={value(f.key)} disabled={bill.status === 'paid'} onChange={e => setEdits(x => ({ ...x, [f.key]: e.target.value }))} />
                  ) : (
                    <input type={f.type === 'date' ? 'date' : 'text'} inputMode={f.type === 'money' ? 'decimal' : undefined} className={f.key in edits ? 'changed' : ''}
                      value={value(f.key)} disabled={bill.status === 'paid'} onChange={e => setEdits(x => ({ ...x, [f.key]: e.target.value }))} />
                  )}
                </div>
              ))}
            </div>
            {dirty && (
              <div className="bp-actions" style={{ marginTop: 10 }}>
                <button className="bl-btn" disabled={busy} onClick={() => run({ action: 'edit', edit: edits })}>Save changes</button>
                <button className="bl-btn bl-btn-ghost" onClick={() => setEdits({})}>Undo</button>
                <span className="bl-muted">The checks run again when you save.</span>
              </div>
            )}
          </div>

          {/* Decision */}
          <div className="bp-sec">
            <h4>Decision</h4>
            {bill.decided_at && (
              <div className="bl-muted" style={{ marginBottom: 8 }}>
                {BILL_STATUS_LABELS[bill.status]} {fmtDate(bill.decided_at)}
                {bill.over_allocation_reason ? ` — over allocation: ${OVER_ALLOCATION_LABELS[bill.over_allocation_reason]}` : ''}
                {bill.decline_reason ? ` — ${bill.decline_reason}` : ''}{bill.decision_note ? ` (${bill.decision_note})` : ''}
              </div>
            )}
            {bill.status === 'paid' ? <div className="bl-muted">Paid {fmtDate(bill.paid_at)}.</div> : (
              <div className="bp-actions">
                {bill.status === 'received' && <button className="bl-btn bl-btn-ok" disabled={busy || dirty} onClick={() => setMode(mode === 'approve' ? null : 'approve')}>Approve…</button>}
                {bill.status !== 'rejected' && <button className="bl-btn bl-btn-danger" disabled={busy} onClick={() => setMode(mode === 'decline' ? null : 'decline')}>Decline…</button>}
                {decided && bill.auto_approved && bill.status === 'approved' && (
                  <span className="bl-muted">Approved by itself (its trade is on auto-approve). Undoing it turns that off.</span>
                )}
                {decided && <button className="bl-btn bl-btn-ghost" disabled={busy} onClick={() => {
                  if (bill.auto_approved && bill.status === 'approved') {
                    const why = prompt('Why shouldn\'t it have approved itself? (optional — it helps IRC learn)')
                    if (why === null) return
                    void run({ action: 'reopen', note: why })
                  } else void run({ action: 'reopen' })
                }}>Undo {bill.status === 'approved' ? 'approval' : 'decline'}</button>}
                <button className="bl-btn bl-btn-ghost" disabled={busy} onClick={() => run({ action: 'hold', onHold: !bill.on_hold })}>{bill.on_hold ? 'Take off hold' : 'Put on hold'}</button>
                {dirty && <span className="bl-muted">Save or undo your changes first.</span>}
              </div>
            )}

            {mode === 'approve' && bill.status === 'received' && (
              <div className="bp-box">
                {over && (
                  <div className="bp-field">
                    <label>It&apos;s over the allocation — why approve it?</label>
                    <select value={overReason} onChange={e => setOverReason(e.target.value as OverAllocationReason)}>
                      <option value="">Choose…</option>
                      {OVER_ALLOCATION_REASONS.map(r => <option key={r} value={r}>{OVER_ALLOCATION_LABELS[r]}</option>)}
                    </select>
                  </div>
                )}
                {needAcks.map(f => (
                  <label key={f.code} className="bp-check">
                    <input type="checkbox" checked={acks.has(f.code)} onChange={e => setAcks(s => { const n = new Set(s); if (e.target.checked) n.add(f.code); else n.delete(f.code); return n })} />
                    <span>I&apos;ve checked this: {f.message}</span>
                  </label>
                ))}
                {bill.flags.some(f => f.code === 'bank_changed') && <div className="bp-flag bp-flag-block">You can approve the invoice, but it won&apos;t be paid until the new bank details are confirmed by phone and approved.</div>}
                <div className="bp-field" style={{ marginTop: 6 }}>
                  <label>Note (optional)</label>
                  <input value={note} onChange={e => setNote(e.target.value)} />
                </div>
                <div className="bp-actions" style={{ marginTop: 8 }}>
                  <button className="bl-btn bl-btn-ok" disabled={busy || (!!over && !overReason) || needAcks.some(f => !acks.has(f.code))}
                    onClick={() => run({ action: 'approve', overAllocationReason: overReason || null, acknowledged: [...acks], note }, () => { setMode(null); setNote('') })}>
                    Approve {fmtMoney(payableAmount(bill))}
                  </button>
                  <button className="bl-btn bl-btn-ghost" onClick={() => setMode(null)}>Cancel</button>
                </div>
              </div>
            )}

            {mode === 'decline' && (
              <div className="bp-box">
                <div className="bp-field">
                  <label>Why?</label>
                  <select value={declineReason} onChange={e => setDeclineReason(e.target.value)}>
                    {DECLINE_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                </div>
                <div className="bp-field" style={{ marginTop: 6 }}>
                  <label>Note (optional)</label>
                  <input value={note} onChange={e => setNote(e.target.value)} />
                </div>
                <div className="bp-actions" style={{ marginTop: 8 }}>
                  <button className="bl-btn bl-btn-danger" disabled={busy} onClick={() => run({ action: 'decline', reason: declineReason, note }, async () => {
                    setMode(null); setNote('')
                    if (bill.communication_id) {
                      const j = await post(bill.id, { action: 'decline_draft', reason: declineReason }).catch(() => null)
                      if (j?.draft) setDraft(j.draft)
                    }
                  })}>Decline</button>
                  <button className="bl-btn bl-btn-ghost" onClick={() => setMode(null)}>Cancel</button>
                </div>
              </div>
            )}

            {draft !== null && bill.communication_id && (
              <div className="bp-box">
                <div className="bp-field">
                  <label>Let the trade know? (a reply to their email — change it as you like)</label>
                  <textarea rows={7} value={draft} onChange={e => setDraft(e.target.value)} />
                </div>
                <div className="bp-actions" style={{ marginTop: 8 }}>
                  <button className="bl-btn" disabled={busy || !draft.trim()} onClick={async () => {
                    setBusy(true)
                    try {
                      const res = await fetch('/api/communications/reply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commId: bill.communication_id, body: draft }) })
                      const j = await res.json().catch(() => ({}))
                      if (!res.ok) throw new Error(j.error ?? 'It couldn\'t be sent.')
                      setDraft(null)
                    } catch (err) {
                      setError(err instanceof Error ? err.message : String(err))
                    } finally {
                      setBusy(false)
                    }
                  }}>Send reply</button>
                  <button className="bl-btn bl-btn-ghost" onClick={() => setDraft(null)}>Don&apos;t send</button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  )
}
