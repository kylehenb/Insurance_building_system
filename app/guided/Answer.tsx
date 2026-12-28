'use client'

import { useId, useState } from 'react'
import { COMMON_ROOMS, readNumber, warnings, type Input, type Item, type Value, type Way } from '@/lib/guided-inspection/items'

type Props<T extends Input['type']> = { input: Extract<Input, { type: T }>; item: Item; value: Value | undefined; rooms: string[]; done: (v: Value) => void }

/** The way to answer one question by tapping or typing. Nothing is ever chosen beforehand. */
export function Answer({ item, value, rooms, done }: { item: Item & { kind: 'answer' }; value: Value | undefined; rooms: string[]; done: (v: Value) => void }) {
  const p = { item, value, rooms, done }
  switch (item.input.type) {
    case 'choice': return <Choice {...p} input={item.input} />
    case 'many': return <Many {...p} input={item.input} />
    case 'rooms': return <Many {...p} input={{ type: 'many', none: item.input.none, other: true, options: rooms.map(r => ({ value: r, label: r })) }} />
    case 'number': return <NumberBox {...p} input={item.input} />
    case 'text': return <TextBox {...p} input={item.input} />
    case 'ways': return <Ways {...p} input={item.input} />
  }
}

/** Rooms to choose from: the ones so far, then the usual ones. */
export const roomNames = (have: string[], not: string) =>
  [...new Set([...have, ...COMMON_ROOMS, 'Outside'])].filter(r => r !== not)

function Other({ label, add }: { label: string; add: (text: string) => void }) {
  const [open, setOpen] = useState(false)
  const [typed, setTyped] = useState('')
  if (!open) return <button className="gi-plain" onClick={() => setOpen(true)}>{label}</button>
  return (
    <form className="gi-type" onSubmit={e => { e.preventDefault(); if (typed.trim()) { add(typed.trim()); setTyped(''); setOpen(false) } }}>
      <input autoFocus aria-label={label} value={typed} onChange={e => setTyped(e.target.value)} />
      <button disabled={!typed.trim()}>Add</button>
    </form>
  )
}

function Choice({ input, value, done }: Props<'choice'>) {
  const typed = typeof value === 'string' && !input.options.some(o => o.value === value) ? value : null
  return (
    <>
      <div className="gi-choices">
        {input.options.map(o => <button key={o.value} aria-pressed={value === o.value} onClick={() => done(o.value)}>{o.label}</button>)}
        {typed && <button aria-pressed onClick={() => done(typed)}>{typed}</button>}
      </div>
      {input.other && <Other label="Something else" add={done} />}
    </>
  )
}

function Many({ input, item, value, done }: Props<'many'>) {
  const [chosen, setChosen] = useState<string[]>(Array.isArray(value) ? (value as string[]) : [])
  const toggle = (v: string) => setChosen(c => (c.includes(v) ? c.filter(x => x !== v) : [...c, v]))
  const warn = warnings(item, chosen)
  return (
    <>
      <div className="gi-choices">
        {input.options.map(o => <button key={o.value} aria-pressed={chosen.includes(o.value)} onClick={() => toggle(o.value)}>{o.label}</button>)}
        {chosen.filter(c => !input.options.some(o => o.value === c)).map(c => <button key={c} aria-pressed onClick={() => toggle(c)}>{c}</button>)}
      </div>
      {input.other && <Other label="Something else" add={t => setChosen(c => (c.includes(t) ? c : [...c, t]))} />}
      {warn.length > 0 && <div className="gi-warn" role="alert">{warn.map(w => <p key={w}>{w}</p>)}</div>}
      {chosen.length
        ? <button className="gi-main" onClick={() => done(chosen)}>Done</button>
        : <button className="gi-main" onClick={() => done([])}>{input.none}</button>}
    </>
  )
}

function NumberBox({ input, item, value, done }: Props<'number'>) {
  const [typed, setTyped] = useState(typeof value === 'number' ? String(value) : '')
  const help = useId()
  const n = readNumber(typed, input)
  const unit = { m: 'metres', mm: 'mm', '%': '%' }[input.unit]
  const wrong = typed.trim().length > 0 && n === null
  return (
    <>
      <form className="gi-type gi-number" onSubmit={e => { e.preventDefault(); if (n !== null) done(n) }}>
        <input inputMode="decimal" autoComplete="off" aria-label={`${item.short}, in ${unit}`} aria-describedby={help} aria-invalid={wrong} placeholder="0" value={typed} onChange={e => setTyped(e.target.value)} />
        <span>{unit}</span>
        <button className="gi-enter" disabled={n === null}>Enter</button>
      </form>
      <p id={help} className="gi-small">{wrong ? `Between ${input.min} and ${input.max} ${unit}.` : input.unit === 'm' && n !== null && Number(typed) >= 100 ? `That’s ${n} metres.` : ''}</p>
    </>
  )
}

function TextBox({ input, item, value, done }: Props<'text'>) {
  const [typed, setTyped] = useState(typeof value === 'string' ? value : '')
  return (
    <>
      {!!input.quick?.length && <div className="gi-choices">{input.quick.map(q => <button key={q} aria-pressed={value === q} onClick={() => done(q)}>{q}</button>)}</div>}
      <form className="gi-type" onSubmit={e => { e.preventDefault(); if (typed.trim()) done(typed.trim()) }}>
        <textarea rows={2} aria-label={item.short} value={typed} onChange={e => setTyped(e.target.value)} />
        <button className="gi-enter" disabled={!typed.trim()}>Enter</button>
      </form>
    </>
  )
}

const BY: { value: Way['by']; label: string }[] = [{ value: 'doorway', label: 'Doorway' }, { value: 'open', label: 'Open' }, { value: 'stairs', label: 'Stairs' }]

function Ways({ value, rooms, done }: Props<'ways'>) {
  const [ways, setWays] = useState<Way[]>(Array.isArray(value) ? (value as Way[]) : [])
  const add = (to: string) => setWays(w => (w.some(x => x.to === to) ? w : [...w, { to, by: 'doorway' }]))
  return (
    <>
      {ways.map(w => (
        <div key={w.to} className="gi-way" role="group" aria-label={`Way to ${w.to}`}>
          <b>{w.to}</b>
          {BY.map(b => <button key={b.value} aria-pressed={w.by === b.value} onClick={() => setWays(ways.map(x => (x.to === w.to ? { ...x, by: b.value } : x)))}>{b.label}</button>)}
          <button aria-label={`Remove ${w.to}`} onClick={() => setWays(ways.filter(x => x.to !== w.to))}>✕</button>
        </div>
      ))}
      <div className="gi-choices">
        {rooms.filter(r => !ways.some(w => w.to === r)).map(r => <button key={r} onClick={() => add(r)}>{r}</button>)}
      </div>
      <Other label="Another room" add={add} />
      <button className="gi-main" disabled={!ways.length} onClick={() => done(ways)}>Done</button>
    </>
  )
}
