'use client'

import { useCallback, useEffect, useState } from 'react'
import { ManualText } from '@/components/manual/ManualText'

// Settings → Office manual (tech spec §27): the pages IRC writes and keeps up
// to date about how the office works. Read-only — nobody edits a page by
// hand. If something's wrong or has changed, say so ("Tell IRC") and it's
// used at once and worked into the page overnight.

type PageItem = { path: string; title: string; version: number; updated_at: string; updated_by: string }
type Page = PageItem & { body: string; keys: string[] }
type Version = { id: string; path: string; version: number; title: string; reason: string | null; updated_by: string; created_at: string }
type Lesson = { id: string; feature: string; applies_when: string; lesson: string; updated_at: string }
type Takeaway = { id: string; lesson: string; applies_when: string }

interface ManualData {
  pages: PageItem[]
  page: Page | null
  history: Version[]
  taughtSince: Lesson[]
  lastRun: { ran_at: string; summary: { mode?: string; changed?: string[] } | null } | null
  canWrite: boolean
  canTell: boolean
}

const when = (iso: string) => new Date(iso).toLocaleString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
const date = (iso: string) => new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })
const BY: Record<string, string> = { seed: 'first draft', nightly: 'nightly update', owner: 'from what you said' }

const GROUPS: { label: string; test: (path: string) => boolean }[] = [
  { label: 'Stages of a job', test: p => p.startsWith('stages/') },
  { label: 'The office', test: p => p === 'standards' || p === 'writing' },
  { label: 'Insurers', test: p => p.startsWith('insurers/') },
  { label: 'People and companies', test: p => p.startsWith('people/') },
]

export default function ManualPage() {
  const [data, setData] = useState<ManualData | null>(null)
  const [path, setPath] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [writing, setWriting] = useState(false)
  const [said, setSaid] = useState('')
  const [telling, setTelling] = useState(false)
  const [takeaways, setTakeaways] = useState<Takeaway[] | null>(null)

  const load = useCallback(async (p: string | null) => {
    const res = await fetch(`/api/manual${p ? `?path=${encodeURIComponent(p)}` : ''}`)
    const json = await res.json().catch(() => ({}))
    if (res.ok) {
      setData(json as ManualData)
      setError(null)
    } else {
      setError(json.error ?? 'Could not load the office manual')
    }
  }, [])

  useEffect(() => {
    let live = true
    fetch(`/api/manual${path ? `?path=${encodeURIComponent(path)}` : ''}`)
      .then(async res => ({ ok: res.ok, json: await res.json().catch(() => ({})) }))
      .then(({ ok, json }) => {
        if (!live) return
        if (ok) {
          setData(json as ManualData)
          setError(null)
          // Open the first page when none is chosen yet
          if (!path && (json as ManualData).pages.length) setPath((json as ManualData).pages[0].path)
        } else {
          setError(json.error ?? 'Could not load the office manual')
        }
      })
    return () => { live = false }
  }, [path])

  async function writeNow() {
    setWriting(true)
    setError(null)
    const res = await fetch('/api/manual', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'write' }) })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) setError(json.error ?? 'Could not write the manual')
    await load(path)
    if (!path && res.ok) setPath(null)
    setWriting(false)
  }

  async function tell() {
    if (!said.trim()) return
    setTelling(true)
    const res = await fetch('/api/manual', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'tell', path, said }) })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) setError(json.error ?? 'Could not pass that on')
    else {
      setTakeaways(json.takeaways ?? [])
      setSaid('')
      await load(path)
    }
    setTelling(false)
  }

  if (!data) return <div className="p-8 text-sm text-subtle">{error ?? 'Loading…'}</div>

  const page = data.page

  return (
    <div className="p-8 max-w-6xl">
      <div className="mb-6">
        <a href="/dashboard/settings" className="text-xs text-subtle hover:text-ink">← Settings</a>
        <div className="flex items-start justify-between gap-4 mt-1">
          <div>
            <h1 className="text-2xl font-semibold text-ink">Office manual</h1>
            <p className="text-sm text-subtle mt-1 max-w-3xl">
              How this office works, written by IRC from what you do and say, and kept up to date every night. The AI reads the pages that apply before it suggests anything.
              Nobody edits it by hand: if something&apos;s wrong or has changed, just say so.
            </p>
          </div>
          {data.canWrite && (
            <button
              onClick={writeNow}
              disabled={writing}
              className="shrink-0 text-sm border border-line-3 rounded px-3 py-1.5 text-ink bg-white hover:bg-cream disabled:opacity-50"
              title={data.pages.length ? 'Work in what has been taught since the last update, now rather than tonight' : 'Write the first draft now from the last 3 months'}
            >
              {writing ? (data.pages.length ? 'Updating… (a minute or two)' : 'Writing… (a few minutes)') : data.pages.length ? 'Update now' : 'Write it now'}
            </button>
          )}
        </div>
        {data.lastRun && <p className="text-xs text-subtle mt-2">Last written {when(data.lastRun.ran_at)}{data.lastRun.summary?.changed ? ` · ${data.lastRun.summary.changed.length} page${data.lastRun.summary.changed.length === 1 ? '' : 's'} changed` : ''}</p>}
        {error && <p className="text-sm text-[#9f1239] mt-2">{error}</p>}
      </div>

      {data.pages.length === 0 ? (
        <div className="bg-white border border-line-3 rounded-lg px-6 py-10 text-sm text-subtle text-center">
          IRC hasn&apos;t written the manual yet. The first draft is written overnight from the last 3 months of jobs, emails and what you&apos;ve taught it.
        </div>
      ) : (
        <div className="flex gap-6 items-start">
          <nav className="w-64 shrink-0 bg-white border border-line-3 rounded-lg p-3 space-y-4">
            {GROUPS.map(g => {
              const items = data.pages.filter(p => g.test(p.path))
              if (!items.length) return null
              return (
                <div key={g.label}>
                  <div className="text-[11px] uppercase tracking-wide text-subtle mb-1">{g.label}</div>
                  {items.map(p => (
                    <button
                      key={p.path}
                      onClick={() => { setPath(p.path); setTakeaways(null) }}
                      className={`block w-full text-left text-sm rounded px-2 py-1 ${p.path === path ? 'bg-cream text-ink font-medium' : 'text-ink hover:bg-cream'}`}
                    >
                      {p.title}
                    </button>
                  ))}
                </div>
              )
            })}
          </nav>

          <div className="flex-1 min-w-0 space-y-6">
            {page && (
              <div className="bg-white border border-line-3 rounded-lg p-6">
                <h2 className="text-lg font-semibold text-ink">{page.title}</h2>
                <p className="text-xs text-subtle mt-0.5 mb-4">Updated {when(page.updated_at)} ({BY[page.updated_by] ?? page.updated_by}) · version {page.version}</p>
                <ManualText text={page.body} />
              </div>
            )}

            {data.canTell && (
              <div className="bg-white border border-line-3 rounded-lg p-4">
                <div className="text-sm font-semibold text-ink">Something wrong or changed?</div>
                <p className="text-xs text-subtle mt-0.5">Say it the way you&apos;d tell a new employee. IRC uses it straight away and works it into the page tonight.</p>
                <textarea
                  value={said}
                  onChange={e => setSaid(e.target.value)}
                  rows={3}
                  placeholder={'e.g. "We send for signature the same day the quote is approved, not the next day"'}
                  className="mt-2 w-full border border-line-3 rounded px-3 py-2 text-sm"
                />
                <div className="flex justify-end mt-2">
                  <button onClick={tell} disabled={telling || !said.trim()} className="text-sm rounded px-3 py-1.5 bg-tan text-white disabled:opacity-50">
                    {telling ? 'Telling IRC…' : 'Tell IRC'}
                  </button>
                </div>
                {takeaways && (
                  <div className="mt-3 text-sm">
                    {takeaways.length
                      ? <>
                        <div className="text-ink font-medium">Got it — from now on:</div>
                        <ul className="list-disc pl-5 mt-1 space-y-0.5">{takeaways.map(t => <li key={t.id}>{t.lesson} <span className="text-subtle">(when: {t.applies_when})</span></li>)}</ul>
                      </>
                      : <div className="text-subtle">IRC didn&apos;t take anything general from that — say it as something to do from now on.</div>}
                  </div>
                )}
              </div>
            )}

            {data.taughtSince.length > 0 && (
              <div className="bg-white border border-line-3 rounded-lg p-4">
                <div className="text-sm font-semibold text-ink">Taught since the last update ({data.taughtSince.length})</div>
                <p className="text-xs text-subtle mt-0.5 mb-2">Already in use; worked into the pages tonight.</p>
                <ul className="space-y-1.5">
                  {data.taughtSince.map(l => (
                    <li key={l.id} className="text-sm text-ink">{l.lesson} <span className="text-xs text-subtle">— when: {l.applies_when}</span></li>
                  ))}
                </ul>
              </div>
            )}

            <div className="bg-white border border-line-3 rounded-lg p-4">
              <div className="text-sm font-semibold text-ink mb-2">{page ? 'This page\'s changes' : 'What changed lately'}</div>
              {data.history.length === 0
                ? <p className="text-sm text-subtle">No changes yet.</p>
                : (
                  <ul className="space-y-1.5">
                    {data.history.map(v => (
                      <li key={v.id} className="text-sm text-ink">
                        <span className="text-xs text-subtle mr-2">{date(v.created_at)} · v{v.version}</span>
                        {!page && <span className="font-medium mr-1">{v.title}:</span>}
                        {v.reason ?? 'Updated'}
                      </li>
                    ))}
                  </ul>
                )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
