'use client'

import { useEffect, useRef, useState } from 'react'
import type { CardStep, CardWithContext } from '@/lib/actions/cards'
import type { StepDetail } from '@/lib/actions/steps'
import type { StepField } from '@/lib/actions/step-fields'

// A step on an action card, opened: what it will do in full (the note's
// text, the order to lodge, the work order or documents and their email,
// and for a report or quote step each change beside what's there now),
// with its details editable before it runs. Saving changes the step, not the
// job — that happens when the step is done; Do steps on the card saves what's
// still unsaved here first. An order can be corrected
// straight away, as on the Insurer Orders page.

type Values = Record<string, string | number | boolean | null>

async function post(url: string, body: unknown) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong')
  return data
}

const valuesOf = (fields: StepField[]): Values => Object.fromEntries(fields.map(f => [f.key, f.value]))
const changed = (now: Values, was: Values) => Object.fromEntries(Object.entries(now).filter(([k, v]) => (v ?? '') !== (was[k] ?? '')))

interface Props {
  card: CardWithContext
  step: CardStep
  editable: boolean
  onCard(card: CardWithContext): void
  onMessage(text: string, error?: boolean): void
  /** Lets the card save what's changed here before it runs its steps */
  registerFlush(stepId: string, flush: (() => Promise<void>) | null): void
}

export function StepPanel({ card, step, editable, onCard, onMessage, registerFlush }: Props) {
  const [detail, setDetail] = useState<StepDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [values, setValues] = useState<Values>({})
  const [record, setRecord] = useState<Values>({})
  const [busy, setBusy] = useState<'step' | 'record' | null>(null)
  const [version, setVersion] = useState(0)
  const base = `/api/actions/${card.id}/steps/${step.id}`

  useEffect(() => {
    let cancelled = false
    fetch(base)
      .then(async r => {
        const body = await r.json().catch(() => ({}))
        if (!r.ok) throw new Error(body.error ?? 'Could not load the step')
        return body as StepDetail
      })
      .then(d => {
        if (cancelled) return
        setDetail(d)
        setValues(valuesOf(d.fields))
        setRecord(d.record ? valuesOf(d.record.fields) : {})
      })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load the step') })
    return () => { cancelled = true }
  }, [base, version])

  const stepChanges = detail ? changed(values, valuesOf(detail.fields)) : {}
  const recordChanges = detail?.record ? changed(record, valuesOf(detail.record.fields)) : {}
  // Unsaved changes go when the card's steps are done (a failed save stops them)
  const pending = useRef({ stepChanges, recordChanges })
  pending.current = { stepChanges, recordChanges }
  useEffect(() => {
    if (!editable) return
    registerFlush(step.id, async () => {
      const { stepChanges: s, recordChanges: r } = pending.current
      if (Object.keys(r).length) await post(`${base}/record`, { values: r })
      if (Object.keys(s).length) onCard((await post(base, { args: s })).card)
    })
    return () => registerFlush(step.id, null)
  }, [editable, base, step.id, registerFlush, onCard])

  async function saveStep() {
    setBusy('step')
    try {
      const { card: updated } = await post(base, { args: stepChanges })
      onCard(updated)
      onMessage('Step changed.')
      setVersion(v => v + 1)
    } catch (err) {
      onMessage(err instanceof Error ? err.message : 'Could not save', true)
    } finally {
      setBusy(null)
    }
  }

  async function saveRecord() {
    setBusy('record')
    try {
      const { message } = await post(`${base}/record`, { values: recordChanges })
      onMessage(message ?? 'Saved.')
      setVersion(v => v + 1)
    } catch (err) {
      onMessage(err instanceof Error ? err.message : 'Could not save', true)
    } finally {
      setBusy(null)
    }
  }

  if (error) return <div className="sp sp-note is-error">{error}</div>
  if (!detail) return <div className="sp sp-note">Loading…</div>

  const changes = detail.changes
  // Fields a change row shows in its place ("Proposed"), not again in the form below
  const inRows = new Set((changes?.items ?? []).map(i => i.field).filter((f): f is string => !!f && detail.fields.some(d => d.key === f)))
  const formFields = detail.fields.filter(f => !inRows.has(f.key))
  const empty = !formFields.length && !detail.preview && !detail.record && !detail.note && !changes
  const stepButtons = editable && Object.keys(stepChanges).length > 0 && (
    <div className="sp-actions">
      <button type="button" className="ac-btn primary" disabled={!!busy} onClick={saveStep}>{busy === 'step' ? 'Saving…' : 'Save changes'}</button>
      <button type="button" className="ac-btn" disabled={!!busy} onClick={() => setValues(valuesOf(detail.fields))}>Undo changes</button>
      <span className="sp-hint">Nothing is done until you do the step.</span>
    </div>
  )

  return (
    <div className="sp">
      {detail.note && <div className="sp-note">{detail.note}</div>}

      {detail.record && (
        <section className="sp-section">
          <div className="sp-title">{detail.record.title}</div>
          {detail.record.warnings.map(w => <div key={w} className="sp-warn">{w}</div>)}
          <Form fields={detail.record.fields} values={record} disabled={!editable || !!busy} onChange={(k, v) => setRecord(r => ({ ...r, [k]: v }))} />
          {editable && Object.keys(recordChanges).length > 0 && (
            <div className="sp-actions">
              <button type="button" className="ac-btn primary" disabled={!!busy} onClick={saveRecord}>{busy === 'record' ? 'Saving…' : 'Save to the order'}</button>
              <button type="button" className="ac-btn" disabled={!!busy} onClick={() => setRecord(valuesOf(detail.record!.fields))}>Undo changes</button>
              <span className="sp-hint">Saves on the order now, before it&apos;s lodged.</span>
            </div>
          )}
        </section>
      )}

      {changes && (
        <section className="sp-section">
          <div className="sp-title">{changes.title}</div>
          {changes.items.length > 0 && (
            <div className="sp-changes">
              {changes.items.map((c, i) => {
                const field = c.field ? detail.fields.find(f => f.key === c.field) : undefined
                return (
                  <div key={`${c.label}-${i}`} className={`sp-change k-${c.kind}`}>
                    <div className="sp-change-label">{c.label}</div>
                    <div className="sp-change-cols">
                      <div className="sp-change-col was">
                        <span className="sp-change-tag">Now</span>
                        <div className="sp-change-text">{c.before ?? <i>{c.kind === 'add' ? 'Nothing yet' : 'Empty'}</i>}</div>
                      </div>
                      <div className="sp-change-col will">
                        <span className="sp-change-tag">{c.kind === 'remove' ? 'Removed' : 'Proposed'}</span>
                        {field
                          ? <FieldInput field={field} value={values[field.key]} disabled={!editable || !!busy} onChange={v => setValues(r => ({ ...r, [field.key]: v }))} />
                          : <div className="sp-change-text">{c.after ?? <i>{c.kind === 'remove' ? 'Taken off' : 'Cleared'}</i>}</div>}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
          {changes.notes.map(n => <div key={n} className="sp-note sp-change-note">{n}</div>)}
          {inRows.size > 0 && stepButtons}
        </section>
      )}

      {formFields.length > 0 && (
        <section className="sp-section">
          {(detail.record || detail.preview || changes) && <div className="sp-title">This step</div>}
          <Form fields={formFields} values={values} disabled={!editable || !!busy} onChange={(k, v) => setValues(r => ({ ...r, [k]: v }))} />
          {stepButtons}
        </section>
      )}

      {detail.preview && (
        <section className="sp-section">
          <div className="sp-title">{detail.preview.title}</div>
          <pre className="sp-preview">{detail.preview.text}</pre>
        </section>
      )}

      {empty && <div className="sp-note">Nothing more to show for this step.</div>}
      <style>{PANEL_CSS}</style>
    </div>
  )
}

/** One field's control, as the form and a change row show it */
function FieldInput({ field: f, value: v, disabled, onChange }: {
  field: StepField
  value: Values[string] | undefined
  disabled: boolean
  onChange(value: string | boolean): void
}) {
  const text = v === null || v === undefined ? '' : String(v)
  return f.type === 'textarea' ? (
    <textarea value={text} disabled={disabled} rows={Math.min(14, Math.max(3, text.split('\n').length + 1))} onChange={e => onChange(e.target.value)} />
  ) : f.type === 'select' ? (
    <select value={text} disabled={disabled} onChange={e => onChange(e.target.value)}>
      <option value="">—</option>
      {f.options?.map(o => <option key={o} value={o}>{o.replace(/_/g, ' ')}</option>)}
    </select>
  ) : f.type === 'checkbox' ? (
    <input type="checkbox" checked={v === true} disabled={disabled} onChange={e => onChange(e.target.checked)} />
  ) : (
    <input value={text} disabled={disabled} inputMode={f.type === 'number' ? 'decimal' : undefined}
      placeholder={f.type === 'list' ? 'Comma separated' : undefined} onChange={e => onChange(e.target.value)} />
  )
}

function Form({ fields, values, disabled, onChange }: {
  fields: StepField[]
  values: Values
  disabled: boolean
  onChange(key: string, value: string | boolean): void
}) {
  return (
    <div className="sp-form">
      {fields.map(f => (
        <label key={f.key} className={`sp-field t-${f.type}`} title={f.hint}>
          <span>{f.label}</span>
          <FieldInput field={f} value={values[f.key]} disabled={disabled} onChange={v => onChange(f.key, v)} />
        </label>
      ))}
    </div>
  )
}

const PANEL_CSS = `
  .sp { margin-top: 8px; display: flex; flex-direction: column; gap: 10px; }
  .sp-note { font-size: 12px; color: var(--subtle); }
  .sp-note.is-error { color: var(--danger-dark); }
  .sp-section { border: 0.5px solid var(--line-2); border-radius: 8px; background: var(--paper); padding: 8px 12px 10px; }
  .sp-title { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--subtle); margin-bottom: 6px; }
  .sp-warn { font-size: 12px; color: var(--danger-dark); background: var(--danger-bg); border-radius: 6px; padding: 4px 8px; margin-bottom: 6px; }
  .sp-form { display: flex; flex-direction: column; gap: 6px; }
  .sp-field { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--subtle); }
  .sp-field > span { width: 120px; flex-shrink: 0; }
  .sp-field.t-textarea { align-items: flex-start; }
  .sp-field.t-textarea > span { padding-top: 6px; }
  .sp-field input:not([type=checkbox]), .sp-field select, .sp-field textarea { flex: 1; min-width: 0; font: inherit; font-size: 13px; color: var(--ink); padding: 5px 8px; border: 0.5px solid var(--line-strong); border-radius: 6px; background: var(--paper); }
  .sp-field textarea { line-height: 1.5; resize: vertical; }
  .sp-field input[type=checkbox] { accent-color: var(--ink); }
  .sp-field :disabled { background: var(--surface-3); color: var(--body); }
  .sp-field input:focus, .sp-field select:focus, .sp-field textarea:focus { outline: none; border-color: var(--gold); }
  .sp-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 8px; }
  .sp-actions .ac-btn { font-size: 12px; padding: 4px 12px; }
  .sp-hint { font-size: 11px; color: var(--faint); }
  .sp-preview { margin: 0; max-height: 280px; overflow: auto; font: inherit; font-size: 12px; line-height: 1.5; color: var(--body); white-space: pre-wrap; }
  .sp-changes { display: flex; flex-direction: column; gap: 10px; }
  .sp-change { border-left: 3px solid var(--line-strong); padding-left: 10px; }
  .sp-change.k-add { border-left-color: var(--success, #3a7d44); }
  .sp-change.k-remove { border-left-color: var(--danger-dark); }
  .sp-change.k-change { border-left-color: var(--gold); }
  .sp-change-label { font-size: 12px; font-weight: 600; color: var(--ink); margin-bottom: 4px; }
  .sp-change-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .sp-change-col { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
  .sp-change-tag { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--faint); }
  .sp-change-text { font-size: 12px; line-height: 1.5; color: var(--body); white-space: pre-wrap; overflow-wrap: anywhere; }
  .sp-change-col.was .sp-change-text { color: var(--subtle); }
  .k-remove .sp-change-col.was .sp-change-text { text-decoration: line-through; }
  .sp-change-col.will .sp-change-text { color: var(--ink); }
  .sp-change-col textarea, .sp-change-col input:not([type=checkbox]), .sp-change-col select { width: 100%; box-sizing: border-box; font: inherit; font-size: 13px; line-height: 1.5; color: var(--ink); padding: 5px 8px; border: 0.5px solid var(--line-strong); border-radius: 6px; background: var(--paper); resize: vertical; }
  .sp-change-col :disabled { background: var(--surface-3); color: var(--body); }
  .sp-change-note { margin-top: 8px; }
  @media (max-width: 560px) {
    .sp-field { flex-direction: column; align-items: stretch; } .sp-field > span { width: auto; }
    .sp-change-cols { grid-template-columns: 1fr; }
  }
`
