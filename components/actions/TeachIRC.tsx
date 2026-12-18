'use client'

import { useState } from 'react'
import type { DebriefPoint } from '@/lib/learning/debrief'

// Tell IRC on a card (tech spec §24.8): the card's one box for anything you
// say about it — news for the job, a step or the whole card to change, that
// it's dealt with, why it was right or wrong and how you work. It's done, and
// what you say is turned into a few takeaways that work from the next card on. They show here straight away;
// reword or remove any that it got wrong. Saying nothing is fine: a plain
// confirm or skip still counts.

async function post(url: string, body: unknown) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong')
  return data
}

/** Sends what was said about a card; returns the takeaways */
export async function teachCard(cardId: string, comment: string): Promise<DebriefPoint[]> {
  if (!comment.trim()) return []
  const { takeaways } = await post(`/api/actions/${cardId}/teach`, { comment })
  return takeaways ?? []
}

/** The takeaways, each with Reword and Remove */
export function GotIt({ points, onChange }: { points: DebriefPoint[]; onChange: (points: DebriefPoint[]) => void }) {
  const [editing, setEditing] = useState<string | null>(null)
  const [text, setText] = useState('')
  const [when, setWhen] = useState('')
  const [error, setError] = useState('')
  if (!points.length) return null

  async function save(p: DebriefPoint) {
    try {
      await post(`/api/learning/taught/${p.id}`, { lesson: text, applies_when: when })
      onChange(points.map(x => (x.id === p.id ? { ...x, lesson: text.trim() || x.lesson, applies_when: when.trim() || x.applies_when } : x)))
      setEditing(null)
    } catch (err) { setError(err instanceof Error ? err.message : 'Couldn\'t save it') }
  }
  async function remove(p: DebriefPoint, oneOff = false) {
    try {
      await post(`/api/learning/taught/${p.id}`, oneOff ? { one_off: true } : { remove: true })
      onChange(points.filter(x => x.id !== p.id))
    } catch (err) { setError(err instanceof Error ? err.message : 'Couldn\'t remove it') }
  }

  return (
    <div className="teach-got">
      <div className="teach-got-head">Got it — from now on:</div>
      <ul>
        {points.map(p => (
          <li key={p.id}>
            {editing === p.id ? (
              <div className="teach-edit">
                <textarea value={text} onChange={e => setText(e.target.value)} rows={2} />
                <input value={when} onChange={e => setWhen(e.target.value)} placeholder="When it applies" />
                <div>
                  <button className="ac-btn primary" onClick={() => save(p)}>Save</button>
                  <button className="ac-btn ghost" onClick={() => setEditing(null)}>Cancel</button>
                </div>
              </div>
            ) : (
              <>
                <span className="teach-lesson">{p.lesson}</span>
                <span className="teach-when">When: {p.applies_when}{p.shared ? ' · everywhere IRC writes' : ''}{p.replaced ? ' · updated an earlier one' : ''}</span>
                <span className="teach-acts">
                  <button className="ac-link" onClick={() => { setEditing(p.id); setText(p.lesson); setWhen(p.applies_when) }}>Reword</button>
                  <button className="ac-link" onClick={() => remove(p, true)} title="Right for this card only — keep it as a one-off, not a rule">Just this card</button>
                  <button className="ac-link" onClick={() => remove(p)}>Remove</button>
                </span>
              </>
            )}
          </li>
        ))}
      </ul>
      {error && <div className="ac-error">{error}</div>}
      <style>{TEACH_CSS}</style>
    </div>
  )
}

/** What Tell IRC did: the card as it is now (when it changed), the takeaways, and a note */
export type Told = { change: 'none' | 'step' | 'card' | 'closed'; step: string | null; card: unknown | null; takeaways: DebriefPoint[]; note: string | null; noted?: string | null }

/** Sends what was said in Tell IRC: news kept on the job, the card changed or closed where it asks, always taught from */
export async function tellCard(cardId: string, said: string, stepId?: string | null): Promise<Told> {
  return post(`/api/actions/${cardId}/tell`, { said, ...(stepId ? { step_id: stepId } : {}) })
}

/**
 * The card's one box (§24.8), always there: type or dictate anything about
 * the card in plain words — what you did or found out, steps or the whole
 * card to change, that it's dealt with, how you work — several at once. IRC
 * sorts it out, does it, and shows what it took from it.
 */
export function TellIRC({ cardId, value, onValue, busy, open, onTold, onError }: {
  cardId: string
  value: string; onValue: (v: string) => void; busy: boolean
  /** Still on the list: it can be changed or closed, not only taught from */
  open: boolean
  onTold: (told: Told) => void; onError: (text: string) => void
}) {
  const [saving, setSaving] = useState(false)
  async function send() {
    if (!value.trim()) return
    setSaving(true)
    try {
      const told = await tellCard(cardId, value.trim())
      onValue('')
      onTold(told)
    } catch (err) { onError(err instanceof Error ? err.message : 'Couldn\'t do that') }
    setSaving(false)
  }
  return (
    <div className={`tell${saving ? ' is-busy' : ''}`}>
      <textarea
        className="tell-text"
        value={value}
        disabled={saving}
        onChange={e => onValue(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && value.trim()) { e.preventDefault(); send() } }}
        // Grows with what's typed or dictated, up to 10 lines
        rows={value ? Math.min(10, Math.max(3, value.split('\n').reduce((n, l) => n + Math.ceil((l.length + 1) / 38), 0))) : 1}
        placeholder="Tell IRC anything — type or dictate"
        title={open
          ? 'What you did or found out, what to change (a step or the whole card), that it\'s dealt with, how you work — all in one go'
          : 'What happened, or how you work — IRC learns from it'}
        aria-label="Tell IRC about this card"
      />
      {(value.trim() || saving) && (
        <button type="button" className="tell-send" disabled={busy || saving || !value.trim()} onClick={send}>
          {saving ? 'Working on it…' : 'Send'}
        </button>
      )}
      <style>{TEACH_CSS}</style>
    </div>
  )
}

const TEACH_CSS = `
  .tell { margin-top: 12px; display: flex; gap: 8px; align-items: flex-end; }
  .tell-text { flex: 1; min-width: 0; font: inherit; font-size: 13px; line-height: 1.4; padding: 7px 10px; border: 0.5px solid var(--line-strong); border-radius: 10px; background: var(--surface-2); color: var(--ink); resize: vertical; }
  .tell-text:focus { outline: none; border-color: var(--ink); background: var(--paper); }
  .tell.is-busy .tell-text { opacity: .6; }
  .tell-send { flex-shrink: 0; font: inherit; font-size: 13px; font-weight: 600; color: var(--cream); background: var(--ink); border: none; border-radius: 16px; padding: 7px 14px; cursor: pointer; }
  .tell-send:disabled { opacity: .55; cursor: default; }
  .teach-got { margin-top: 10px; background: var(--success-bg-2); border: 0.5px solid #cfe5d8; border-radius: 8px; padding: 8px 10px; }
  .teach-got-head { font-size: 12px; font-weight: 600; color: var(--teal); }
  .teach-got ul { list-style: none; margin: 4px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
  .teach-got li { display: flex; flex-direction: column; gap: 1px; }
  .teach-lesson { font-size: 13px; color: var(--ink); line-height: 1.4; }
  .teach-when { font-size: 11px; color: var(--subtle); }
  .teach-acts { display: flex; gap: 12px; }
  .teach-edit { display: flex; flex-direction: column; gap: 6px; }
  .teach-edit textarea, .teach-edit input { font: inherit; font-size: 13px; padding: 6px 8px; border: 0.5px solid var(--line-strong); border-radius: 6px; background: var(--paper); }
  .teach-edit > div { display: flex; gap: 6px; }
`
