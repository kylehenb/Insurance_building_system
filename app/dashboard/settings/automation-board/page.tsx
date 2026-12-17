'use client'

import { useEffect, useState } from 'react'
import type { AutomationBoard, BoardKind, BoardWeek } from '@/lib/learning/board'

// Settings → Automation board (tech spec §24.12): how much of the work IRC
// now does by itself, and where each kind of decision stands on its way
// there. Read-only: the switches are on "What the AI has learned".

type BoardData = AutomationBoard & { labels: Record<string, string> }

const RISK: Record<string, string> = { low: 'Stays in the office', medium: 'Trades and job changes', high: 'Insurers, homeowners, money' }
const SETTLED_STATUS: Record<string, string> = { open: 'Waiting for your yes', accepted: 'Accepted — to be built', done: 'Built', dismissed: 'Kept as a lesson' }
const weekLabel = (w: string) => new Date(`${w}T00:00:00+08:00`).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })
const date = (iso: string) => new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })

function kindName(k: BoardKind, labels: Record<string, string>) {
  const name = labels[k.kind] ?? k.kind.replace(/[_:]/g, ' ')
  return k.feature === 'action_card' ? `Whole cards: ${name}` : name
}

function Status({ k }: { k: BoardKind }) {
  const pill = 'text-[11px] rounded-full px-2 py-0.5 border whitespace-nowrap'
  if (k.status === 'running') return <span className={`${pill} bg-ink text-cream border-ink`}>Running by itself</span>
  if (k.status === 'ready') return <a href="/dashboard/settings/learning" className={`${pill} border-tan text-ink hover:bg-cream`}>Ready — turn on</a>
  if (k.status === 'turned_off') return <span className={`${pill} border-line-3 text-subtle`}>Off after an undo</span>
  return <span className={`${pill} border-line-3 text-subtle`}>{k.to_go} more untouched to go</span>
}

/** Weekly share done by itself: one series, so no legend; hover a week for its figures; a table for screen readers */
function Weeks({ weeks }: { weeks: BoardWeek[] }) {
  const [hover, setHover] = useState<number | null>(null)
  const H = 96
  const shown = hover !== null ? weeks[hover] : null
  return (
    <div>
      <div className="relative h-[120px]" onMouseLeave={() => setHover(null)}>
        <div className="absolute inset-x-0 top-0 h-[96px] border-b border-line-3" aria-hidden />
        <div className="absolute inset-x-0 top-0 flex items-end gap-[2px] h-[96px]" aria-hidden>
          {weeks.map((w, i) => (
            <div key={w.week} className="flex-1 h-full flex items-end cursor-default" onMouseEnter={() => setHover(i)}>
              <div
                className={`w-full rounded-t ${hover === i ? 'bg-ink' : 'bg-tan'}`}
                style={{ height: w.share ? Math.max(2, (w.share / 100) * H) : 0 }}
              />
            </div>
          ))}
        </div>
        <div className="absolute inset-x-0 top-[100px] flex gap-[2px] text-[10px] text-subtle" aria-hidden>
          {weeks.map((w, i) => <div key={w.week} className="flex-1 text-center">{i % 2 === weeks.length % 2 || i === weeks.length - 1 ? weekLabel(w.week) : ''}</div>)}
        </div>
        {shown && (
          <div className="absolute top-0 right-0 bg-white border border-line-3 rounded-md px-2.5 py-1.5 text-xs text-ink shadow-sm pointer-events-none">
            <div className="font-semibold">Week of {weekLabel(shown.week)}</div>
            <div>{shown.share === null ? 'Nothing decided' : `${shown.share}% done by IRC by itself`}</div>
            <div className="text-subtle">{shown.by_itself} by itself · {shown.by_person} by a person{shown.wrong ? ` · ${shown.wrong} undone or corrected` : ''}</div>
          </div>
        )}
      </div>
      <table className="sr-only">
        <caption>Share of the work IRC did by itself, by week</caption>
        <thead><tr><th>Week of</th><th>Share by itself</th><th>By itself</th><th>By a person</th><th>Undone or corrected</th></tr></thead>
        <tbody>{weeks.map(w => <tr key={w.week}><td>{weekLabel(w.week)}</td><td>{w.share ?? '—'}%</td><td>{w.by_itself}</td><td>{w.by_person}</td><td>{w.wrong}</td></tr>)}</tbody>
      </table>
    </div>
  )
}

export default function AutomationBoardPage() {
  const [data, setData] = useState<BoardData | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    fetch('/api/learning/board')
      .then(async res => ({ ok: res.ok, json: await res.json().catch(() => ({})) }))
      .then(({ ok, json }) => {
        if (!live) return
        if (ok) setData(json as BoardData)
        else setError(json.error ?? 'Could not load the automation board')
      })
    return () => { live = false }
  }, [])

  if (!data) return <div className="p-6 text-sm text-subtle">{error ?? 'Loading…'}</div>

  const now = data.weeks.at(-1)?.share ?? null
  const then = data.weeks.at(-5)?.share ?? null
  const running = data.kinds.filter(k => k.status === 'running').length
  const ready = data.kinds.filter(k => k.status === 'ready').length

  return (
    <div className="max-w-4xl mx-auto p-6">
      <h1 className="text-lg font-semibold text-ink">Automation board</h1>
      <p className="text-sm text-subtle mt-1 mb-6">
        How much of the work IRC does by itself, and how close each kind of decision is to running by itself. A kind earns it by being confirmed
        untouched — the bar rises with what&apos;s at stake — and goes back to asking first the moment something it did is undone.
      </p>

      <section className="bg-white border border-line-3 rounded-lg p-4 mb-6">
        <div className="flex items-baseline gap-3 flex-wrap">
          <span className="text-3xl font-semibold text-ink">{now === null ? '—' : `${now}%`}</span>
          <span className="text-sm text-subtle">of the work done by IRC by itself this week</span>
          {now !== null && then !== null && (
            <span className={`text-xs ${now >= then ? 'text-[#2d6a4f]' : 'text-[#9f1239]'}`}>{now >= then ? '▲' : '▼'} {Math.abs(now - then)} pts on 4 weeks ago</span>
          )}
        </div>
        <p className="text-xs text-subtle mt-1 mb-4">
          Cards IRC ran by itself, to-dos, bookings and chase dates it set itself — less any undone or corrected — out of everything decided.
          {` ${running} kind${running === 1 ? '' : 's'} running by itself, ${ready} ready to turn on.`}
        </p>
        <Weeks weeks={data.weeks} />
      </section>

      <h2 className="text-sm font-semibold text-ink mb-2">On the way to running by itself</h2>
      {data.kinds.length === 0 ? (
        <p className="text-sm text-subtle mb-6">No decisions on action cards yet.</p>
      ) : (
        <div className="bg-white border border-line-3 rounded-lg divide-y divide-line-3 mb-6">
          {data.kinds.map(k => (
            <div key={`${k.feature}:${k.kind}`} className="px-4 py-3 flex items-center gap-4">
              <div className="flex-1 min-w-0">
                <div className="text-sm text-ink truncate">{kindName(k, data.labels)}</div>
                <div className="text-xs text-subtle mt-0.5">
                  {RISK[k.risk]} · {k.accepted} of the last {k.decided} untouched (looks at {k.needed})
                  {k.status === 'turned_off' && k.off_reason ? ` · ${k.off_reason}` : ''}
                </div>
                <div className="h-1.5 bg-line-3 rounded mt-1.5" aria-hidden>
                  <div className="h-1.5 bg-tan rounded" style={{ width: `${Math.round((k.accepted / k.needed) * 100)}%` }} />
                </div>
              </div>
              <Status k={k} />
            </div>
          ))}
        </div>
      )}

      <h2 className="text-sm font-semibold text-ink mb-2">Already does by itself (last 30 days)</h2>
      <div className="grid sm:grid-cols-3 gap-3 mb-6">
        {data.self_acting.map(s => (
          <div key={s.feature} className="bg-white border border-line-3 rounded-lg p-3">
            <div className="text-xs text-subtle">{s.label}</div>
            <div className="text-xl font-semibold text-ink mt-1">{s.done ? `${Math.round((s.right / s.done) * 100)}%` : '—'}</div>
            <div className="text-xs text-subtle">{s.done ? `${s.right} of ${s.done} left as IRC did them` : 'None yet'}</div>
          </div>
        ))}
      </div>

      {data.settled.length > 0 && (
        <>
          <h2 className="text-sm font-semibold text-ink mb-1">Settled — ready to become plain code</h2>
          <p className="text-xs text-subtle mb-2">Followed again and again, never contradicted. As code they&rsquo;re cheaper, tested and can&rsquo;t drift. Each is put to you once in the health check on Today.</p>
          <div className="bg-white border border-line-3 rounded-lg divide-y divide-line-3 mb-6">
            {data.settled.map(l => (
              <div key={l.id} className="p-3 flex items-start gap-3 text-sm text-ink">
                <div className="flex-1 min-w-0">
                  <div>{l.lesson}</div>
                  <div className="text-xs text-subtle mt-0.5">When {l.applies_when} · followed {l.support_count} times since {date(l.created_at)}</div>
                </div>
                <span className="text-[11px] rounded-full px-2 py-0.5 border border-line-3 text-subtle whitespace-nowrap">{SETTLED_STATUS[l.suggestion?.status ?? ''] ?? 'Put to you tonight'}</span>
              </div>
            ))}
          </div>
        </>
      )}

      <h2 className="text-sm font-semibold text-ink mb-2">What went wrong lately</h2>
      <div className="bg-white border border-line-3 rounded-lg p-4 text-sm text-ink space-y-3">
        {data.undos.length === 0 && data.held_back.length === 0 && <p className="text-subtle">Nothing undone, and no lesson held back.</p>}
        {data.undos.length > 0 && (
          <div>
            <div className="text-xs font-semibold text-subtle mb-1">Undone after IRC did them by itself</div>
            <ul className="space-y-1">{data.undos.map((u, i) => <li key={i}>{date(u.at)} — {u.title}{u.why ? <span className="text-subtle">: {u.why}</span> : null}</li>)}</ul>
          </div>
        )}
        {data.held_back.length > 0 && (
          <div>
            <div className="text-xs font-semibold text-subtle mb-1">Lessons held back — they went against one of your past decisions</div>
            <ul className="space-y-1">{data.held_back.map((h, i) => <li key={i}>When {h.applies_when}: {h.lesson}{h.why ? <span className="text-subtle"> — {h.why}</span> : null}</li>)}</ul>
          </div>
        )}
        {data.open_questions > 0 && <p className="text-xs text-subtle">{data.open_questions} question{data.open_questions === 1 ? '' : 's'} waiting for your next briefing.</p>}
      </div>
    </div>
  )
}
