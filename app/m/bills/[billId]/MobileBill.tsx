'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import {
  ACKNOWLEDGE_FLAGS, BILL_KIND_LABELS, BILL_STATUS_LABELS, DECLINE_REASONS, OVER_ALLOCATION_LABELS, OVER_ALLOCATION_REASONS,
  payableAmount, type BillSupport, type OverAllocationReason,
} from '@/lib/bills/types'
import type { BillDetail } from '@/lib/bills/list'

// The phone's bill: read it, open the PDF, and decide. The rules are the
// server's (lib/bills/decide.ts): an over-allocation reason, the "checked"
// ticks, nothing paid to unapproved bank details. Editing what was read and
// moving it to another job stay on the full site.

type Detail = BillDetail & { showBank: boolean }

const money = (v: number | null | undefined) => (v == null ? '—' : new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' }).format(Number(v)))
const date = (s: string | null | undefined) => {
  if (!s) return '—'
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00`) : new Date(s)
  return d.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })
}

async function post(billId: string, body: Record<string, unknown>) {
  const res = await fetch(`/api/bills/${billId}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(json.error ?? 'That didn\'t work.')
  return json
}

export function MobileBill({ billId }: { billId: string }) {
  const [detail, setDetail] = useState<Detail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<'approve' | 'decline' | null>(null)
  const [overReason, setOverReason] = useState<OverAllocationReason | ''>('')
  const [acks, setAcks] = useState<Set<string>>(new Set())
  const [declineReason, setDeclineReason] = useState<string>(DECLINE_REASONS[0])
  const [note, setNote] = useState('')
  const [support, setSupport] = useState<BillSupport | null>(null)
  const [draft, setDraft] = useState<string | null>(null)

  const load = useCallback(async () => {
    const res = await fetch(`/api/bills/${billId}`)
    const json = await res.json().catch(() => ({}))
    if (!res.ok) { setError(json.error ?? 'The invoice couldn\'t be loaded.'); return }
    setDetail(json)
    setSupport(json.bill.support ?? null)
  }, [billId])
  useEffect(() => { void load() }, [load])

  const over = detail?.bill.flags.find(f => f.code === 'over_allocation')
  // When it's over, look for what on the job agreed to more (cached after the first look)
  useEffect(() => {
    if (!detail || !over || support) return
    post(detail.bill.id, { action: 'support' }).then(j => setSupport(j.support)).catch(() => null)
  }, [detail, over, support])

  async function run(body: Record<string, unknown>, done: string, after?: () => void | Promise<void>) {
    setBusy(true)
    setError(null)
    try {
      await post(billId, body)
      setToast(done)
      setTimeout(() => setToast(null), 3500)
      setMode(null)
      setNote('')
      await load()
      await after?.()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (error && !detail) return <div className="mp-empty mp-err">{error}</div>
  if (!detail) return <div className="mp-empty">Loading…</div>
  const b = detail.bill
  const a = b.allocation
  const needAcks = b.flags.filter(f => ACKNOWLEDGE_FLAGS.includes(f.code))
  const decided = b.status === 'approved' || b.status === 'rejected'

  return (
    <>
      <div className="mp-card">
        <div style={{ fontSize: 18, fontWeight: 700 }}>{b.trade_name ?? b.supplier_name ?? 'Unknown sender'}</div>
        <div className="mp-row-sub">{BILL_KIND_LABELS[b.kind]}{b.invoice_number ? ` · #${b.invoice_number}` : ''} · {BILL_STATUS_LABELS[b.status]}{b.on_hold ? ' · on hold' : ''}</div>
        <div style={{ fontSize: 26, fontWeight: 700, margin: '8px 0 2px' }}>{money(payableAmount(b))}</div>
        <div className="mp-row-sub">{b.amount_to_pay != null && b.amount_to_pay !== b.amount_inc_gst ? `Invoice total ${money(b.amount_inc_gst)} · ` : ''}GST {money(b.gst)}</div>
        <div style={{ marginTop: 8 }}>
          <div className="mp-kv"><span>Job</span><span>{b.job_id ? <Link href={`/m/jobs/${b.job_id}`}>{b.job_number}{b.address ? ` · ${b.address}` : ''}</Link> : 'Not on a job yet'}</span></div>
          {b.work_order_ref && <div className="mp-kv"><span>Work order</span><span>{b.work_order_ref}</span></div>}
          <div className="mp-kv"><span>Received</span><span>{date(b.received_at)}</span></div>
          <div className="mp-kv"><span>Pay by</span><span>{b.kind === 'deposit' ? 'Now (deposit)' : date(b.pay_by)}</span></div>
          {b.stated_due_date && <div className="mp-kv"><span>Invoice says due</span><span>{date(b.stated_due_date)}</span></div>}
          {b.description && <div className="mp-kv"><span>For</span><span>{b.description}</span></div>}
        </div>
        {detail.pdfUrl && <a className="mp-btn" style={{ width: '100%', marginTop: 10 }} href={detail.pdfUrl} target="_blank" rel="noreferrer">Open the invoice</a>}
      </div>

      {a && (
        <div className="mp-card">
          <h2>Allocation</h2>
          <div className="mp-kv"><span>Allocated</span><span>{money(a.allocation)}</span></div>
          <div className="mp-kv"><span>Invoiced on the work order</span><span>{money(a.invoiced)}</span></div>
          <div className="mp-kv"><span>{a.remaining != null && a.remaining < 0 ? 'Over by' : 'Left'}</span><span style={a.remaining != null && a.remaining < 0 ? { color: '#b3261e', fontWeight: 700 } : undefined}>{a.remaining == null ? '—' : money(Math.abs(a.remaining))}</span></div>
          <div className="mp-note">Before GST.</div>
        </div>
      )}

      <div className="mp-card">
        <h2>Checks</h2>
        {b.flags.length === 0 && <span className="mp-chip ok">All checks pass</span>}
        {b.flags.map(f => (
          <div key={f.code} style={{ padding: '6px 0', fontSize: 14.5 }}>
            <span className={`mp-chip ${f.severity === 'info' ? 'ok' : f.severity}`}>{f.severity === 'block' ? 'Must sort' : f.severity === 'warn' ? 'Check' : 'Note'}</span> {f.message}
          </div>
        ))}
        {detail.pendingBankChange && (
          <div className="mp-note">New bank details are waiting for approval{detail.pendingBankChange.is_change ? ' — they differ from the saved ones. Phone the trade on the number on file before approving.' : '.'} <Link href="/dashboard/bills/bank?desktop=1">Bank details</Link></div>
        )}
      </div>

      {over && (
        <div className="mp-card">
          <h2>On the job about a higher amount</h2>
          {!support && <div className="mp-note">Looking through the job&apos;s emails and notes…</div>}
          {support && !support.items.length && <div className="mp-note">{support.summary || 'Nothing found agreeing to a higher amount.'}</div>}
          {support?.items.map((s, i) => (
            <div key={i} style={{ padding: '6px 0', borderBottom: '0.5px solid var(--line-faint)' }}>
              <div style={{ fontSize: 14.5, fontStyle: 'italic' }}>“{s.quote}”</div>
              <div className="mp-row-sub">{s.source === 'work_order' ? 'Work order' : s.source}{s.from ? ` · ${s.from}` : ''}{s.date ? ` · ${date(s.date)}` : ''}</div>
            </div>
          ))}
        </div>
      )}

      {b.decided_at && (
        <div className="mp-note">
          {BILL_STATUS_LABELS[b.status]} {date(b.decided_at)}
          {b.over_allocation_reason ? ` — over allocation: ${OVER_ALLOCATION_LABELS[b.over_allocation_reason]}` : ''}
          {b.decline_reason ? ` — ${b.decline_reason}` : ''}{b.decision_note ? ` (${b.decision_note})` : ''}
          {b.variation_card_id ? ' · a to-do to claim the variation is on the action cards' : ''}
        </div>
      )}

      {error && <div className="mp-note mp-err">{error}</div>}

      {b.status !== 'paid' && mode === null && (
        <div className="mp-btns" style={{ marginTop: 10 }}>
          {b.status === 'received' && <button className="mp-btn ok" disabled={busy} onClick={() => setMode('approve')}>Approve</button>}
          {b.status !== 'rejected' && <button className="mp-btn danger" disabled={busy} onClick={() => setMode('decline')}>Decline</button>}
          {decided && b.auto_approved && b.status === 'approved' && <div className="mp-note" style={{ flexBasis: '100%' }}>Approved by itself — its trade is on auto-approve. Undoing it turns that off.</div>}
          {decided && <button className="mp-btn" disabled={busy} onClick={() => run({ action: 'reopen' }, b.auto_approved && b.status === 'approved' ? 'Undone — auto-approve for this trade is off.' : 'Undone.')}>Undo {b.status === 'approved' ? 'approval' : 'decline'}</button>}
          <button className="mp-btn" disabled={busy} onClick={() => run({ action: 'hold', onHold: !b.on_hold }, b.on_hold ? 'Taken off hold.' : 'On hold.')}>{b.on_hold ? 'Take off hold' : 'Hold'}</button>
        </div>
      )}
      {b.status === 'needs_matching' && <div className="mp-note">Put it on a job on the full site first. <Link href={`/dashboard/bills?open=${b.id}&desktop=1`}>Open it there</Link></div>}

      {mode === 'approve' && (
        <div className="mp-card">
          <h2>Approve {money(payableAmount(b))}</h2>
          {over && (
            <>
              <div className="mp-note">It&apos;s over the allocation. Why approve it?</div>
              <select value={overReason} onChange={e => setOverReason(e.target.value as OverAllocationReason)}>
                <option value="">Choose…</option>
                {OVER_ALLOCATION_REASONS.map(r => <option key={r} value={r}>{OVER_ALLOCATION_LABELS[r]}</option>)}
              </select>
              {overReason === 'variation' && <div className="mp-note">IRC will add a to-do to claim it from the insurer.</div>}
            </>
          )}
          {needAcks.map(f => (
            <label key={f.code} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', padding: '10px 0', fontSize: 15 }}>
              <input type="checkbox" style={{ width: 22, height: 22, flexShrink: 0 }} checked={acks.has(f.code)}
                onChange={e => setAcks(s => { const n = new Set(s); if (e.target.checked) n.add(f.code); else n.delete(f.code); return n })} />
              <span>I&apos;ve checked this: {f.message}</span>
            </label>
          ))}
          {b.flags.some(f => f.code === 'bank_changed') && <div className="mp-note mp-err">It won&apos;t be paid until the new bank details are confirmed by phone and approved.</div>}
          <textarea value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)" style={{ marginTop: 8, minHeight: 60 }} />
          <div className="mp-btns" style={{ marginTop: 8 }}>
            <button className="mp-btn" onClick={() => setMode(null)} disabled={busy}>Cancel</button>
            <button className="mp-btn ok" disabled={busy || (!!over && !overReason) || needAcks.some(f => !acks.has(f.code))}
              onClick={() => run({ action: 'approve', overAllocationReason: overReason || null, acknowledged: [...acks], note }, 'Approved.')}>
              {busy ? 'Approving…' : 'Approve'}
            </button>
          </div>
        </div>
      )}

      {mode === 'decline' && (
        <div className="mp-card">
          <h2>Decline</h2>
          <select value={declineReason} onChange={e => setDeclineReason(e.target.value)}>
            {DECLINE_REASONS.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
          <textarea value={note} onChange={e => setNote(e.target.value)} placeholder="Note (optional)" style={{ marginTop: 8, minHeight: 60 }} />
          <div className="mp-btns" style={{ marginTop: 8 }}>
            <button className="mp-btn" onClick={() => setMode(null)} disabled={busy}>Cancel</button>
            <button className="mp-btn danger" disabled={busy} onClick={() => run({ action: 'decline', reason: declineReason, note }, 'Declined.', async () => {
              if (!b.communication_id) return
              const j = await post(b.id, { action: 'decline_draft', reason: declineReason }).catch(() => null)
              if (j?.draft) setDraft(j.draft)
            })}>Decline</button>
          </div>
        </div>
      )}

      {draft !== null && b.communication_id && (
        <div className="mp-card">
          <h2>Let the trade know?</h2>
          <div className="mp-note">A reply to their email. Change it as you like.</div>
          <textarea value={draft} onChange={e => setDraft(e.target.value)} style={{ minHeight: 160 }} />
          <div className="mp-btns" style={{ marginTop: 8 }}>
            <button className="mp-btn" onClick={() => setDraft(null)}>Don&apos;t send</button>
            <button className="mp-btn primary" disabled={busy || !draft.trim()} onClick={async () => {
              setBusy(true)
              try {
                const res = await fetch('/api/communications/reply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commId: b.communication_id, body: draft }) })
                const j = await res.json().catch(() => ({}))
                if (!res.ok) throw new Error(j.error ?? 'It couldn\'t be sent.')
                setDraft(null)
                setToast(j.pendingApproval ? 'Sent for approval.' : 'Reply sent.')
              } catch (err) {
                setError(err instanceof Error ? err.message : String(err))
              } finally {
                setBusy(false)
              }
            }}>Send reply</button>
          </div>
        </div>
      )}

      {toast && <div className="mp-toast" role="status" onClick={() => setToast(null)}>{toast}</div>}
    </>
  )
}
