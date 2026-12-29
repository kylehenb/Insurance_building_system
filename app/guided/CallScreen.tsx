'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { COMMON_ROOMS, OUTSIDE_PLACES } from '@/lib/guided-inspection/items'
import { Answer, roomNames } from './Answer'
import type { Call, View } from './core'

type Open = { at: 'type' } | { at: 'rooms' } | { at: 'fix'; room: string; item: string } | null

const Icon = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{children}</svg>
)
const PAUSE = <path d="M8.5 5v14M15.5 5v14" strokeWidth="3" />
const START = <path d="M8 5l11 7-11 7z" fill="currentColor" />
const SPEAKER = <path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11" />
const OFF = <path d="M4 4l16 16" />
const KEYS = <><rect x="3" y="6" width="18" height="12" rx="2" /><path d="M7 10h.01M11 10h.01M15 10h.01M8 14h8" /></>
const HANG_UP = <path d="M3.5 14.5c0-5 17-5 17 0v2l-4.5-1v-2.300c-2.5-.9-5.5-.9-8 0v2.300l-4.5 1z" />

/** The call: the camera, whoever is talking, and very little else. */
export function CallScreen({ call, view, title, saveProblem, end }: { call: Call; view: View; title: string; saveProblem: string | null; end: () => void }) {
  const [open, setOpen] = useState<Open>(null)
  const [typed, setTyped] = useState('')
  const glow = useRef<HTMLDivElement>(null)
  const live = view.phase === 'live'

  useEffect(() => {
    call.onLevel((who, loud) => {
      if (!glow.current) return
      glow.current.dataset.who = who
      glow.current.style.setProperty('--loud', loud.toFixed(2))
    })
    void call.start()
    // Locked, a real call, or another app: hold, and wait for a tap
    const onHide = () => { if (document.hidden) call.hold() }
    document.addEventListener('visibilitychange', onHide)
    return () => { document.removeEventListener('visibilitychange', onHide); call.hold() }
  }, [call])

  // The screen stays on for the whole call
  useEffect(() => {
    if (!live || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let over = false
    navigator.wakeLock.request('screen').then(l => { if (over) void l.release(); else lock = l }, () => {})
    return () => { over = true; void lock?.release() }
  }, [live])

  const show = (o: Open) => { setOpen(o); call.pauseFor(!!o) }
  const status = view.phase === 'connecting' ? 'Connecting' : view.phase === 'held' ? 'Paused' : view.status ? view.status : view.speaking ? 'Talking' : view.hearing ? 'Hearing you' : 'Listening'
  const problem = saveProblem ?? view.problem
  const fix = open?.at === 'fix' ? call.lookUp(open.room, open.item) : null
  const names = call.rooms().map(r => r.name)

  return (
    <div className="gc">
      <div ref={glow} className="gc-glow" data-on={live} aria-hidden />
      <div className="gc-picture">
        <video ref={el => call.attach(el)} playsInline muted autoPlay hidden={!view.camera} />
        <header>
          <button className="gc-room" onClick={() => show({ at: 'rooms' })} disabled={!live}>{view.room ?? title}</button>
        </header>
        <div className="gc-noted" role="status">
          {view.noted.map(n => n.fixable
            ? <button key={n.key} onClick={() => show({ at: 'fix', room: n.room, item: n.item })} aria-label={`${n.text}. Change it`}>{n.text}</button>
            : <span key={n.key}>{n.text}</span>)}
        </div>
        {view.lens && live && (
          <button className="gc-lens" aria-label={view.lens === 'wide' ? 'On 0.5x. Change to 1x' : 'On 1x. Change to 0.5x'} onClick={() => void call.camera.useLens(view.lens === 'wide' ? 'normal' : 'wide')}>
            {view.lens === 'wide' ? '0.5x' : '1x'}
          </button>
        )}
        {view.phase === 'held' && (
          <div className="gc-held"><p>Paused. It can’t see or hear you. Everything so far is saved.</p><button className="gi-main" onClick={() => void call.start()}>Start again</button></div>
        )}
      </div>

      <div className="gc-talk">
        {problem && <p className="gi-problem" role="alert">{problem}</p>}
        <p className="gc-status">{status}</p>
        <p className="gc-caption" aria-live="polite" onClick={() => call.interrupt()}>{view.phase === 'held' ? '' : view.caption}</p>
        {view.taps.length > 0 && live && !open && (
          <div className="gc-taps">{view.taps.map(t => <button key={t.value} onClick={() => call.tapped(t.value)}>{t.label}</button>)}</div>
        )}
      </div>

      {open?.at === 'type'
        ? (
          <form className="gc-type" onSubmit={e => { e.preventDefault(); if (typed.trim()) call.typed(typed.trim()); setTyped(''); show(null) }}>
            <input autoFocus aria-label="Type instead of talking" placeholder="Left wall 3.6, skirting damaged" autoComplete="off" value={typed} onChange={e => setTyped(e.target.value)} />
            <button className="gi-enter">{typed.trim() ? 'Send' : 'Close'}</button>
          </form>
        )
        : (
          <nav className="gc-controls" aria-label="Call">
            <button aria-label={view.phase === 'held' ? 'Start again' : 'Pause'} onClick={() => { if (view.phase === 'held') void call.start(); else call.hold() }}><Icon>{view.phase === 'held' ? START : PAUSE}</Icon></button>
            <button aria-label="Type instead" onClick={() => show({ at: 'type' })} disabled={!live}><Icon>{KEYS}</Icon></button>
            <button className="gc-shutter" aria-label="Take a photo" onClick={() => void call.snap()} disabled={!live || !view.camera || view.taking} />
            <button aria-pressed={view.silent} aria-label="Turn its voice off" onClick={() => call.silence(!view.silent)} disabled={!live}><Icon>{SPEAKER}{view.silent && OFF}</Icon></button>
            <button className="gc-end" aria-label="End the call" onClick={end}><Icon>{HANG_UP}</Icon></button>
          </nav>
        )}

      {open?.at === 'rooms' && (
        <Sheet title="Where are you?" close={() => show(null)}>
          <div className="gi-choices">
            {[...new Set([...names, ...COMMON_ROOMS, ...OUTSIDE_PLACES])].map(r => <button key={r} aria-pressed={r === view.room} onClick={() => { show(null); call.goTo(r) }}>{r}</button>)}
          </div>
        </Sheet>
      )}
      {open?.at === 'fix' && (
        <Sheet title={fix?.item.short ?? 'Change it'} close={() => show(null)}>
          {fix?.item.kind === 'answer' && (
            <Answer item={fix.item} value={undefined} rooms={roomNames(names, fix.room.name)} done={v => { call.put(open.room, open.item, v); show(null) }} />
          )}
          <button className="gi-plain" onClick={() => { call.put(open.room, open.item, null); show(null) }}>I didn’t say that. Take it out</button>
        </Sheet>
      )}
    </div>
  )
}

function Sheet({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  return (
    <div className="gc-sheet" role="dialog" aria-label={title}>
      <div><h2>{title}</h2><button className="gi-plain" onClick={close}>Close</button></div>
      {children}
    </div>
  )
}
