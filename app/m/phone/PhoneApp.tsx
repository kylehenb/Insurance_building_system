'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MobileTabBar } from '@/components/mobile/MobileTabBar'
import { MOBILE_BASE_CSS, TAB_BAR_HEIGHT } from '@/components/mobile/styles'

// The Phone tab (app/m/phone, tech spec §30): the business number's texts and calls, laid out
// for one hand on an iPhone. Views: the list (Messages / Calls), one
// conversation, a new text or call, and settings. Everything goes through
// /api/phone/* (permissions, the activity log and the job feed are there).

type Item = {
  id: string; type: 'sms' | 'phone'; direction: 'inbound' | 'outbound'; content: string | null; status: string | null
  callSeconds: number | null; hasRecording: boolean; at: string; read: boolean; jobId: string | null
}
type Conv = { number: string; display: string; name: string | null; jobId: string | null; jobNumber: string | null; last: Item; lastCall: Item | null; unread: number }
type ListData = { conversations: Conv[]; line: { number: string; display: string } | null; canText: 'allowed' | 'approval' | 'blocked'; canCall: boolean; hasOwnPhone: boolean }
type Match = { name: string | null; contactType: string | null; jobId: string | null; jobNumber: string | null }
type ConvData = { number: string; display: string; match: Match; items: Item[]; canText: boolean }
type Contact = { name: string; detail: string; phone: string }
type View = { kind: 'list'; tab: 'messages' | 'calls' } | { kind: 'conv'; number: string } | { kind: 'new' } | { kind: 'settings' }

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) }, credentials: 'include' })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((json as { error?: string }).error || `Something went wrong (${res.status})`)
  return json as T
}

function when(iso: string): string {
  const d = new Date(iso)
  const now = new Date()
  const days = Math.floor((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400000)
  if (days === 0) return d.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' })
  if (days === 1) return 'Yesterday'
  if (days < 7) return d.toLocaleDateString('en-AU', { weekday: 'long' })
  return d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })
}

const mins = (s: number | null) => (s == null ? '' : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`)

function callLabel(i: Item): string {
  const s = i.status ?? ''
  if (i.direction === 'inbound') {
    if (s === 'voicemail') return `Voicemail ${mins(i.callSeconds)}`
    if (s === 'missed') return 'Missed call'
    if (s === 'answered') return `Incoming call ${mins(i.callSeconds)}`
    return 'Incoming call'
  }
  if (s === 'answered') return `Outgoing call ${mins(i.callSeconds)}`
  if (s === 'calling-you') return 'Calling your phone…'
  if (s === 'dialling') return 'Calling…'
  if (s === 'you-missed') return 'Outgoing call — you didn’t answer'
  if (s === 'cancelled') return 'Outgoing call — cancelled'
  if (s === 'busy') return 'Outgoing call — busy'
  if (s === 'failed') return 'Outgoing call — failed'
  return 'Outgoing call — no answer'
}

function preview(i: Item): string {
  if (i.type === 'phone') return i.status === 'voicemail' && i.content?.startsWith('Voicemail:') ? i.content : callLabel(i)
  return `${i.direction === 'outbound' ? 'You: ' : ''}${i.content ?? ''}`
}

function textStatus(s: string | null): string | null {
  if (!s) return null
  if (s === 'delivered') return 'Delivered'
  if (s.startsWith('failed') || s.startsWith('undelivered')) return 'Not delivered'
  if (s === 'sent') return 'Sent'
  return 'Sending…'
}

function urlB64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4)
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(new ArrayBuffer(raw.length))
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
  return out
}

type NotifyState = 'unsupported' | 'install' | 'ask' | 'on' | 'denied' | 'off-server'

export default function PhoneApp({ vapidKey, initialNumber, initialJob }: { vapidKey: string; initialNumber: string | null; initialJob: string | null }) {
  const [view, setView] = useState<View>(initialNumber ? { kind: 'conv', number: initialNumber } : { kind: 'list', tab: 'messages' })
  const [list, setList] = useState<ListData | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [toast, setToast] = useState<{ message: string; error?: boolean } | null>(null)
  const [notify, setNotify] = useState<NotifyState>('unsupported')
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const say = useCallback((message: string, error?: boolean) => {
    setToast({ message, error })
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(null), error ? 7000 : 4500)
  }, [])

  const loadList = useCallback(() =>
    api<ListData>('/api/phone/conversations')
      .then(d => {
        setList(d)
        setListError(null)
        const waiting = d.conversations.filter(c => c.unread > 0).length
        const nav = navigator as Navigator & { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> }
        if (waiting) nav.setAppBadge?.(waiting).catch(() => {})
        else nav.clearAppBadge?.().catch(() => {})
      })
      .catch((err: Error) => setListError(err.message)), [])

  // Open from a notification or a link: /phone?c=+614…
  const open = useCallback((number: string, push = true) => {
    setView({ kind: 'conv', number })
    if (push) history.pushState({ c: number }, '', `/m/phone?c=${encodeURIComponent(number)}`)
  }, [])
  const back = useCallback(() => {
    setView({ kind: 'list', tab: 'messages' })
    history.pushState({}, '', '/m/phone')
    loadList()
  }, [loadList])

  useEffect(() => {
    const onPop = () => {
      const n = new URLSearchParams(location.search).get('c')
      setView(n ? { kind: 'conv', number: n } : { kind: 'list', tab: 'messages' })
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  // Keep up to date: on open, every 20s while showing, when a notification arrives
  useEffect(() => {
    void loadList()
    const t = setInterval(() => { if (document.visibilityState === 'visible') loadList() }, 20000)
    const onVis = () => { if (document.visibilityState === 'visible') loadList() }
    document.addEventListener('visibilitychange', onVis)
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', onVis) }
  }, [loadList])

  // Notifications: register the worker, and keep this device's subscription fresh
  const subscribe = useCallback(async (ask: boolean): Promise<NotifyState> => {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      const ios = /iPhone|iPad/.test(navigator.userAgent)
      const standalone = (navigator as Navigator & { standalone?: boolean }).standalone || matchMedia('(display-mode: standalone)').matches
      return ios && !standalone ? 'install' : 'unsupported'
    }
    if (!vapidKey) return 'off-server'
    const reg = await navigator.serviceWorker.register('/phone-sw.js', { scope: '/m/' })
    let perm = Notification.permission
    if (perm === 'default' && ask) perm = await Notification.requestPermission()
    if (perm === 'denied') return 'denied'
    if (perm !== 'granted') return 'ask'
    await navigator.serviceWorker.ready
    const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(vapidKey) })
    await api('/api/phone/push', { method: 'POST', body: JSON.stringify(sub.toJSON()) })
    return 'on'
  }, [vapidKey])
  const turnOnNotify = useCallback(() => {
    subscribe(true)
      .then(n => { setNotify(n); if (n === 'on') say('Notifications are on for this phone.') })
      .catch(err => say((err as Error).message, true))
  }, [subscribe, say])

  useEffect(() => {
    subscribe(false).then(n => setNotify(n)).catch(() => {})
    if (!('serviceWorker' in navigator)) return
    const onMsg = (e: MessageEvent) => {
      if (e.data?.type === 'phone-push') loadList()
      if (e.data?.type === 'phone-open' && typeof e.data.url === 'string') {
        const n = new URL(e.data.url).searchParams.get('c')
        if (n) open(n)
      }
    }
    navigator.serviceWorker.addEventListener('message', onMsg)
    return () => navigator.serviceWorker.removeEventListener('message', onMsg)
  }, [subscribe, loadList, open])

  const startCall = useCallback(async (to: string, jobId?: string | null) => {
    try {
      const r = await api<{ name: string | null; yourPhone: string }>('/api/phone/calls', { method: 'POST', body: JSON.stringify({ to, job_id: jobId ?? undefined }) })
      say(`Ringing your phone now — answer it to be put through to ${r.name || 'them'}.`)
    } catch (err) {
      say((err as Error).message, true)
    }
  }, [say])

  const unreadTotal = list?.conversations.filter(c => c.unread > 0).length ?? 0

  return (
    <div className="ph">
      {view.kind === 'list' && (
        <ListView
          data={list} error={listError} tab={view.tab} unread={unreadTotal} notify={notify}
          onTab={tab => setView({ kind: 'list', tab })}
          onOpen={n => open(n)} onNew={() => setView({ kind: 'new' })} onSettings={() => setView({ kind: 'settings' })}
          onEnableNotify={turnOnNotify}
          onCall={startCall}
        />
      )}
      {view.kind === 'conv' && (
        <ConvView number={view.number} jobId={view.number === initialNumber ? initialJob : null} list={list} onBack={back} onCall={startCall} say={say} onChanged={loadList} />
      )}
      {view.kind === 'new' && (
        <NewView canCall={!!list?.canCall} onBack={() => setView({ kind: 'list', tab: 'messages' })} onText={n => open(n)} onCall={startCall} />
      )}
      {view.kind === 'settings' && (
        <SettingsView onBack={() => { setView({ kind: 'list', tab: 'messages' }); loadList() }} say={say} notify={notify}
          onEnableNotify={turnOnNotify} />
      )}
      {toast && <div className={`ph-toast${toast.error ? ' err' : ''}`} role="status" onClick={() => setToast(null)}>{toast.message}</div>}
      <style>{MOBILE_BASE_CSS}</style>
      <style>{CSS}</style>
    </div>
  )
}

// ── The list ─────────────────────────────────────────────────────────────

function ListView(p: {
  data: ListData | null; error: string | null; tab: 'messages' | 'calls'; unread: number; notify: NotifyState
  onTab: (t: 'messages' | 'calls') => void; onOpen: (n: string) => void; onNew: () => void; onSettings: () => void
  onEnableNotify: () => void; onCall: (to: string) => void
}) {
  const convs = useMemo(() => {
    const all = p.data?.conversations ?? []
    if (p.tab === 'messages') return all
    return all.filter(c => c.lastCall).sort((a, b) => (b.lastCall!.at > a.lastCall!.at ? 1 : -1))
  }, [p.data, p.tab])

  return (
    <>
      <header className="ph-head">
        <button className="ph-icon" onClick={p.onSettings} aria-label="Settings">⚙︎</button>
        <h1>Phone{p.unread > 0 && <span className="ph-n">{p.unread}</span>}</h1>
        <button className="ph-icon" onClick={p.onNew} aria-label="New text or call">✎</button>
      </header>
      <div className="ph-segwrap">
        <div className="mp-seg">
          <button className={p.tab === 'messages' ? 'on' : ''} onClick={() => p.onTab('messages')}>Messages</button>
          <button className={p.tab === 'calls' ? 'on' : ''} onClick={() => p.onTab('calls')}>Calls</button>
        </div>
        {p.data?.line && <div className="ph-line">Business number {p.data.line.display}</div>}
      </div>
      <Banners data={p.data} notify={p.notify} onEnableNotify={p.onEnableNotify} onSettings={p.onSettings} />
      <div className="ph-scroll tabbed">
        {p.error && <div className="ph-empty err">{p.error}</div>}
        {!p.data && !p.error && <div className="ph-empty">Loading…</div>}
        {p.data && !convs.length && <div className="ph-empty">{p.tab === 'messages' ? 'No texts or calls yet.' : 'No calls yet.'}</div>}
        {convs.map(c => {
          const it = p.tab === 'calls' ? c.lastCall! : c.last
          const missed = it.type === 'phone' && it.direction === 'inbound' && (it.status === 'missed' || it.status === 'voicemail')
          return (
            <div key={c.number} className={`ph-row${c.unread ? ' unread' : ''}`}>
              <button className="ph-row-main" onClick={() => p.onOpen(c.number)}>
                <span className="ph-dot" aria-hidden>{c.unread ? '●' : ''}</span>
                <span className="ph-row-text">
                  <span className="ph-row-top">
                    <span className={`ph-name${missed ? ' missed' : ''}`}>{c.name || c.display}</span>
                    <span className="ph-when">{when(it.at)}</span>
                  </span>
                  {c.jobNumber && <span className="ph-job">{c.jobNumber}</span>}
                  <span className="ph-prev">{p.tab === 'calls' ? `${it.type === 'phone' ? (it.direction === 'inbound' ? '↙ ' : '↗ ') : ''}${callLabel(it)}` : preview(it)}</span>
                </span>
              </button>
              {p.tab === 'calls' && p.data?.canCall && <button className="ph-call-mini" onClick={() => p.onCall(c.number)} aria-label={`Call ${c.name || c.display}`}>📞</button>}
            </div>
          )
        })}
      </div>
      <MobileTabBar />
    </>
  )
}

function Banners({ data, notify, onEnableNotify, onSettings }: { data: ListData | null; notify: NotifyState; onEnableNotify: () => void; onSettings: () => void }) {
  if (!data) return null
  if (!data.line) return <div className="ph-banner">The business number isn’t set up yet. <button onClick={onSettings}>Settings</button></div>
  if (notify === 'install') return <div className="ph-banner">For notifications, add this to your Home Screen: tap <b>Share</b> <span aria-hidden>⬆︎</span>, then <b>Add to Home Screen</b>, and open it from there.</div>
  if (notify === 'ask') return <div className="ph-banner">Get an alert when a text or call comes in. <button onClick={onEnableNotify}>Turn on notifications</button></div>
  if (notify === 'denied') return <div className="ph-banner">Notifications are off for IRC. Turn them on in the iPhone’s Settings → Notifications → IRC.</div>
  if (data.canCall && !data.hasOwnPhone) return <div className="ph-banner">Add your own mobile so calls can ring you. <button onClick={onSettings}>Add it</button></div>
  return null
}

// ── One conversation ─────────────────────────────────────────────────────

function ConvView({ number, jobId, list, onBack, onCall, say, onChanged }: {
  number: string; jobId: string | null; list: ListData | null; onBack: () => void; onCall: (to: string, jobId?: string | null) => void
  say: (m: string, e?: boolean) => void; onChanged: () => void
}) {
  const [data, setData] = useState<ConvData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const endRef = useRef<HTMLDivElement | null>(null)
  const boxRef = useRef<HTMLTextAreaElement | null>(null)

  const load = useCallback(async () => {
    try {
      setData(await api<ConvData>(`/api/phone/conversations/${encodeURIComponent(number)}`))
      window.dispatchEvent(new Event('phone-read'))
      setError(null)
    } catch (err) {
      setError((err as Error).message)
    }
  }, [number])

  useEffect(() => {
    load()
    const t = setInterval(() => { if (document.visibilityState === 'visible') load() }, 8000)
    const onMsg = (e: MessageEvent) => { if (e.data?.type === 'phone-push') load() }
    navigator.serviceWorker?.addEventListener('message', onMsg)
    return () => { clearInterval(t); navigator.serviceWorker?.removeEventListener('message', onMsg) }
  }, [load])

  const count = data?.items.length ?? 0
  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }) }, [count])

  // Grow the box with the text, up to a few lines
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`
  }, [draft])

  async function send() {
    const body = draft.trim()
    if (!body || sending || !data) return
    setSending(true)
    try {
      await api('/api/phone/texts', { method: 'POST', body: JSON.stringify({ to: data.number, body, job_id: jobId ?? data.match.jobId ?? undefined, name: data.match.name ?? undefined }) })
      setDraft('')
      await load()
      onChanged()
    } catch (err) {
      // "Sent for approval" is a 403 too: keep the text out of the box but say so
      const msg = (err as Error).message
      if (/approval/i.test(msg)) setDraft('')
      say(msg, !/approval/i.test(msg))
    } finally {
      setSending(false)
    }
  }

  const title = data?.match.name || data?.display || number
  const canText = list ? list.canText !== 'blocked' : true
  const lastOut = data ? [...data.items].reverse().find(i => i.type === 'sms' && i.direction === 'outbound') : undefined

  return (
    <>
      <header className="ph-head conv">
        <button className="ph-back" onClick={onBack} aria-label="Back"><svg width="14" height="24" viewBox="0 0 14 24" aria-hidden><path d="M12 2L2 12l10 10" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
        <div className="ph-who">
          <div className="ph-who-name">{title}</div>
          <div className="ph-who-sub">
            {data?.match.name ? data.display : ''}
            {data?.match.jobNumber && data.match.jobId && <a href={`/dashboard/jobs/${data.match.jobId}?desktop=1`}>{data.match.jobNumber}</a>}
          </div>
        </div>
        {list?.canCall && data && <button className="ph-callbtn" onClick={() => onCall(data.number, jobId ?? data.match.jobId)} aria-label="Call">📞</button>}
      </header>
      <div className="ph-scroll thread">
        {error && <div className="ph-empty err">{error}</div>}
        {!data && !error && <div className="ph-empty">Loading…</div>}
        {data && !data.items.length && <div className="ph-empty">No texts or calls with {title} yet.</div>}
        {data?.items.map((i, idx) => {
          const prev = data.items[idx - 1]
          const showTime = !prev || new Date(i.at).getTime() - new Date(prev.at).getTime() > 30 * 60000
          return (
            <div key={i.id}>
              {showTime && <div className="ph-time">{when(i.at)}{when(i.at).includes(':') ? '' : ` ${new Date(i.at).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' })}`}</div>}
              {i.type === 'sms' ? (
                <div className={`ph-bub ${i.direction === 'outbound' ? 'out' : 'in'}`}>{i.content}</div>
              ) : (
                <div className={`ph-callrow${i.direction === 'inbound' && (i.status === 'missed' || i.status === 'voicemail') ? ' missed' : ''}`}>
                  <div>{i.direction === 'inbound' ? '↙' : '↗'} {callLabel(i)}</div>
                  {i.hasRecording && <audio controls preload="none" src={`/api/phone/recording/${i.id}`} />}
                  {i.status === 'voicemail' && i.content?.startsWith('Voicemail:') && <div className="ph-vm">“{i.content.slice(11)}”</div>}
                </div>
              )}
              {i === lastOut && <div className={`ph-status${textStatus(i.status) === 'Not delivered' ? ' err' : ''}`}>{textStatus(i.status)}</div>}
            </div>
          )
        })}
        <div ref={endRef} />
      </div>
      {data && (data.canText && canText ? (
        <div className="ph-compose">
          <textarea ref={boxRef} rows={1} value={draft} placeholder="Text message" onChange={e => setDraft(e.target.value)} enterKeyHint="send"
            onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !('ontouchstart' in window)) { e.preventDefault(); send() } }} />
          <button className="ph-send" onClick={send} disabled={!draft.trim() || sending} aria-label="Send">{sending ? '…' : '↑'}</button>
        </div>
      ) : (
        <div className="ph-compose note">{!canText ? 'You can’t send texts from the business number.' : 'This number can’t get texts (a landline or 1300 number).'}</div>
      ))}
    </>
  )
}

// ── New text or call ─────────────────────────────────────────────────────

function NewView({ canCall, onBack, onText, onCall }: { canCall: boolean; onBack: () => void; onText: (n: string) => void; onCall: (n: string) => void }) {
  const [q, setQ] = useState('')
  const [found, setFound] = useState<Contact[]>([])
  const [busy, setBusy] = useState(false)
  const digits = q.replace(/[^\d+]/g, '')
  const looksLikeNumber = /^[\d\s+()-]{8,}$/.test(q.trim()) && digits.length >= 8

  const searching = q.trim().length >= 2 && !looksLikeNumber
  useEffect(() => {
    if (!searching) return
    const t = setTimeout(async () => {
      setBusy(true)
      try { setFound((await api<{ contacts: Contact[] }>(`/api/phone/contacts?q=${encodeURIComponent(q.trim())}`)).contacts) } catch { setFound([]) }
      setBusy(false)
    }, 300)
    return () => clearTimeout(t)
  }, [q, searching])

  return (
    <>
      <header className="ph-head conv">
        <button className="ph-back" onClick={onBack} aria-label="Back"><svg width="14" height="24" viewBox="0 0 14 24" aria-hidden><path d="M12 2L2 12l10 10" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
        <div className="ph-who"><div className="ph-who-name">New</div></div>
      </header>
      <div className="ph-search">
        <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Name, business or number" inputMode="search" />
      </div>
      <div className="ph-scroll">
        {looksLikeNumber && (
          <div className="ph-row">
            <div className="ph-row-main static"><span className="ph-row-text"><span className="ph-name">{q.trim()}</span></span></div>
            <button className="ph-act" onClick={() => onText(digits)}>Text</button>
            {canCall && <button className="ph-act" onClick={() => onCall(digits)}>Call</button>}
          </div>
        )}
        {busy && <div className="ph-empty">Searching…</div>}
        {!busy && searching && !found.length && <div className="ph-empty">No one with a phone number found. Type the number instead.</div>}
        {searching && found.map(c => (
          <div key={`${c.name}${c.phone}`} className="ph-row">
            <div className="ph-row-main static">
              <span className="ph-row-text">
                <span className="ph-name">{c.name}</span>
                <span className="ph-prev">{[c.phone.replace(/^\+61/, '0'), c.detail].filter(Boolean).join(' · ')}</span>
              </span>
            </div>
            <button className="ph-act" onClick={() => onText(c.phone)}>Text</button>
            {canCall && <button className="ph-act" onClick={() => onCall(c.phone)}>Call</button>}
          </div>
        ))}
      </div>
    </>
  )
}

// ── Settings ─────────────────────────────────────────────────────────────

type Line = { number: string; label: string | null; ring_user_ids: string[]; ring_seconds: number; screen_calls: boolean; show_caller: string; voicemail_greeting: string | null; unread_email_minutes: number; unread_email_to: string | null }
type SetupStep = { key: string; label: string; done: boolean; hint: string }
type SettingsData = { line: Line | null; setup: SetupStep[]; connect: { ok: boolean; message: string } | null; canEdit: boolean; twilioReady: boolean; pushReady: boolean; users: { id: string; name: string; phone: string | null; me: boolean }[] }

function SettingsView({ onBack, say, notify, onEnableNotify }: { onBack: () => void; say: (m: string, e?: boolean) => void; notify: NotifyState; onEnableNotify: () => void }) {
  const [data, setData] = useState<SettingsData | null>(null)
  const [mine, setMine] = useState('')
  const [line, setLine] = useState<Line | null>(null)
  const [saving, setSaving] = useState(false)

  const take = useCallback((d: SettingsData) => {
    setData(d)
    setMine(d.users.find(u => u.me)?.phone ?? '')
    setLine(d.line ? { ...d.line, number: d.line.number.replace(/^\+61(4\d{2})(\d{3})(\d{3})$/, '0$1 $2 $3') } : { number: '', label: null, ring_user_ids: d.users.filter(u => u.me).map(u => u.id), ring_seconds: 15, screen_calls: false, show_caller: 'caller', voicemail_greeting: null, unread_email_minutes: 20, unread_email_to: null })
  }, [])
  useEffect(() => { api<SettingsData>('/api/settings/phone').then(take).catch(err => say((err as Error).message, true)) }, [take, say])

  async function save(body: object, done: string) {
    setSaving(true)
    try {
      const d = await api<SettingsData>('/api/settings/phone', { method: 'PATCH', body: JSON.stringify(body) })
      take(d)
      say(d.connect ? d.connect.message : done, d.connect ? !d.connect.ok : false)
    } catch (err) { say((err as Error).message, true) }
    setSaving(false)
  }

  async function run(url: string, ok: (r: { message?: string; sent?: number }) => string) {
    setSaving(true)
    try {
      const r = await api<{ ok?: boolean; message?: string; sent?: number }>(url, { method: 'POST' })
      say(ok(r), r.ok === false)
      setData(await api<SettingsData>('/api/settings/phone'))
    } catch (err) { say((err as Error).message, true) }
    setSaving(false)
  }

  const set = (patch: Partial<Line>) => setLine(l => (l ? { ...l, ...patch } : l))

  return (
    <>
      <header className="ph-head conv">
        <button className="ph-back" onClick={onBack} aria-label="Back"><svg width="14" height="24" viewBox="0 0 14 24" aria-hidden><path d="M12 2L2 12l10 10" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" /></svg></button>
        <div className="ph-who"><div className="ph-who-name">Settings</div></div>
      </header>
      <div className="ph-scroll ph-set">
        {!data && <div className="ph-empty">Loading…</div>}
        {data && (
          <>
            {data.setup.some(s => !s.done) && (
              <section>
                <h2>Getting set up</h2>
                <ul className="ph-steps">
                  {data.setup.map(s => (
                    <li key={s.key} className={s.done ? 'done' : ''}>
                      <span aria-hidden>{s.done ? '✓' : '○'}</span>
                      <span><b>{s.label}</b>{!s.done && <small>{s.hint}</small>}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            <section>
              <h2>Your mobile</h2>
              <p>Your own phone — where calls ring and where IRC rings you to start a call. Never shown to customers.</p>
              <input value={mine} onChange={e => setMine(e.target.value)} placeholder="0412 345 678" inputMode="tel" />
              <button disabled={saving} onClick={() => save({ my_phone: mine }, 'Your mobile is saved.')}>Save</button>
            </section>
            <section>
              <h2>Notifications</h2>
              {notify === 'on' && <p>On for this phone. <button className="ph-link" disabled={saving} onClick={() => run('/api/phone/push/test', () => 'Test sent — it should show on your phone now.')}>Send a test</button></p>}
              {notify === 'ask' && <button onClick={onEnableNotify}>Turn on notifications</button>}
              {notify === 'install' && <p>Add IRC to your Home Screen first (Share → Add to Home Screen), then open it from there.</p>}
              {notify === 'denied' && <p>Turned off in the iPhone’s Settings → Notifications → IRC.</p>}
              {(notify === 'unsupported' || notify === 'off-server') && <p>{notify === 'off-server' || !data.pushReady ? 'Notifications aren’t set up on the server yet.' : 'This browser can’t get notifications.'}</p>}
            </section>
            {data.canEdit && line && (
              <section>
                <h2>Business number</h2>
                {!data.twilioReady && <p className="warn">The Twilio account details aren’t on the server yet, so nothing can be sent.</p>}
                <label>Number<input value={line.number} onChange={e => set({ number: e.target.value })} placeholder="+61 4…" inputMode="tel" /></label>
                <label className="col">Incoming calls ring
                  {data.users.map(u => (
                    <span key={u.id} className="ph-check">
                      <input type="checkbox" checked={line.ring_user_ids.includes(u.id)} disabled={!u.phone}
                        onChange={e => set({ ring_user_ids: e.target.checked ? [...line.ring_user_ids, u.id] : line.ring_user_ids.filter(x => x !== u.id) })} />
                      {u.name}{u.phone ? ` (${u.phone})` : ' — no mobile saved'}
                    </span>
                  ))}
                </label>
                <label>Ring for (seconds), then IRC voicemail<input type="number" min={5} max={60} value={line.ring_seconds} onChange={e => set({ ring_seconds: Number(e.target.value) })} /></label>
                <p className="ph-hint">Your phone shows who’s calling — just pick up. Set this a few seconds shorter than your phone rings before its own voicemail answers (time it: often about 20–25 seconds), so missed work calls go to IRC’s voicemail.</p>
                <label className="ph-check"><input type="checkbox" checked={line.screen_calls} onChange={e => set({ screen_calls: e.target.checked })} />Ask me to press 1 to answer</label>
                <p className="ph-hint">Only needed if work calls still reach your own voicemail — when you decline a call, your phone is off or out of signal, or you’re on another call. With it on, a call only connects after you press 1, so anything else goes to IRC’s voicemail.</p>
                <label>Your phone shows
                  <select value={line.show_caller} onChange={e => set({ show_caller: e.target.value })}>
                    <option value="caller">The caller’s number</option>
                    <option value="business">The business number</option>
                  </select>
                </label>
                <label>Voicemail greeting<textarea rows={3} value={line.voicemail_greeting ?? ''} onChange={e => set({ voicemail_greeting: e.target.value })} placeholder="Thanks for calling Insurance Repair Co…" /></label>
                <label>Email unread texts after (minutes, 0 = never)<input type="number" min={0} value={line.unread_email_minutes} onChange={e => set({ unread_email_minutes: Number(e.target.value) })} /></label>
                <label>…to<input value={line.unread_email_to ?? ''} onChange={e => set({ unread_email_to: e.target.value })} placeholder="The office email" inputMode="email" /></label>
                <button disabled={saving} onClick={() => save({ line }, 'Phone settings saved.')}>Save</button>
                {data.twilioReady && data.line && <button className="ph-secondary" disabled={saving} onClick={() => run('/api/settings/phone/connect', r => r.message ?? 'Checked.')}>Check connection</button>}
              </section>
            )}
          </>
        )}
      </div>
    </>
  )
}

const CSS = `
  html, body { background: var(--surface-3); overscroll-behavior-y: none; }
  .ph { height: 100dvh; display: flex; flex-direction: column; font-family: var(--font-dm-sans), 'DM Sans', -apple-system, sans-serif; -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; color: var(--ink); }
  .ph button { font: inherit; cursor: pointer; }
  .ph-head { display: flex; align-items: center; gap: 8px; padding: calc(env(safe-area-inset-top) + 8px) 10px 10px; background: var(--ink); color: var(--cream); }
  .ph-head h1 { flex: 1; margin: 0; text-align: center; font-size: 20px; font-weight: 700; display: flex; align-items: center; justify-content: center; gap: 8px; }
  .ph-n { font-size: 13px; background: var(--gold, #c8a96e); color: var(--ink); border-radius: 12px; padding: 1px 8px; }
  .ph-icon, .ph-back, .ph-callbtn { min-width: 44px; min-height: 44px; border: 0; background: none; color: var(--cream); font-size: 22px; }
  .ph-back { display: flex; align-items: center; justify-content: center; }
  .ph-callbtn { font-size: 20px; background: #2f6f46; border-radius: 22px; }
  .ph-who { flex: 1; min-width: 0; }
  .ph-who-name { font-size: 17px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ph-who-sub { font-size: 13px; opacity: .8; display: flex; gap: 10px; }
  .ph-who-sub a { color: var(--cream); text-decoration: underline; }
  .ph-line { font-size: 12px; text-align: center; padding: 5px; background: var(--surface); color: var(--subtle); }
  .ph-banner { margin: 8px 10px 0; padding: 10px 12px; border-radius: 12px; background: #fff7e0; font-size: 14px; line-height: 1.4; }
  .ph-banner button { margin-left: 6px; border: 0; background: var(--ink); color: var(--cream); border-radius: 16px; padding: 6px 12px; font-size: 14px; }
  .ph-scroll { flex: 1; min-height: 0; overflow-y: auto; -webkit-overflow-scrolling: touch; overscroll-behavior: contain; }
  .ph-empty { padding: 48px 20px; text-align: center; color: var(--subtle); font-size: 15px; }
  .ph-empty.err { color: var(--danger, #b42318); }

  .ph-row { display: flex; align-items: center; border-bottom: 0.5px solid var(--line-faint); background: var(--paper); }
  .ph-row-main { flex: 1; min-width: 0; display: flex; gap: 6px; text-align: left; border: 0; background: none; padding: 12px 12px 12px 6px; color: inherit; }
  .ph-row-main.static { padding-left: 14px; }
  .ph-dot { width: 12px; color: #2b6cb0; font-size: 11px; padding-top: 4px; }
  .ph-row-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .ph-row-top { display: flex; gap: 8px; align-items: baseline; }
  .ph-name { flex: 1; min-width: 0; font-size: 16px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .ph-name.missed { color: var(--danger, #b42318); }
  .ph-when { font-size: 13px; color: var(--subtle); flex-shrink: 0; }
  .ph-job { font-size: 12px; color: var(--subtle); }
  .ph-prev { font-size: 14px; color: #6b665e; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .ph-row.unread .ph-prev { color: var(--ink); }
  .ph-call-mini { min-width: 52px; min-height: 52px; border: 0; background: none; font-size: 20px; }
  .ph-act { margin-right: 8px; min-height: 40px; padding: 8px 14px; border-radius: 20px; border: 0.5px solid var(--line-strong, #ccc); background: var(--paper); font-size: 15px; }

  .ph-segwrap { padding: 10px 12px 0; background: var(--surface-3); }
  .ph-segwrap .mp-seg { margin-bottom: 6px; }
  .ph-segwrap .ph-line { background: none; padding: 0 0 6px; }
  .ph-scroll.tabbed { padding-bottom: calc(env(safe-area-inset-bottom) + ${TAB_BAR_HEIGHT + 16}px); }

  .thread { padding: 10px 10px 16px; background: var(--paper); }
  .ph-time { text-align: center; font-size: 12px; color: var(--subtle); margin: 14px 0 6px; }
  .ph-bub { max-width: 78%; padding: 8px 12px; border-radius: 18px; font-size: 16px; line-height: 1.35; margin: 3px 0; white-space: pre-wrap; word-wrap: break-word; }
  .ph-bub.in { background: #ecebe7; border-bottom-left-radius: 5px; }
  .ph-bub.out { background: #2f6f46; color: #fff; margin-left: auto; border-bottom-right-radius: 5px; }
  .ph-status { text-align: right; font-size: 12px; color: var(--subtle); margin: 2px 4px 0; }
  .ph-status.err { color: var(--danger, #b42318); }
  .ph-callrow { margin: 8px auto; max-width: 92%; text-align: center; font-size: 14px; color: #6b665e; background: var(--surface-2); border-radius: 12px; padding: 8px 12px; display: flex; flex-direction: column; gap: 6px; align-items: center; }
  .ph-callrow.missed { color: var(--danger, #b42318); }
  .ph-callrow audio { width: 100%; height: 36px; }
  .ph-vm { color: var(--ink); font-size: 15px; line-height: 1.4; }

  .ph-compose { display: flex; gap: 8px; align-items: flex-end; padding: 8px 10px calc(env(safe-area-inset-bottom) + 8px); background: var(--paper); border-top: 0.5px solid var(--line-faint); }
  .ph-compose.note { font-size: 14px; color: var(--subtle); justify-content: center; }
  .ph-compose textarea { flex: 1; resize: none; font-size: 16px; line-height: 1.35; padding: 9px 14px; border-radius: 20px; border: 0.5px solid var(--line-strong, #ccc); background: var(--surface-3); max-height: 140px; font-family: inherit; }
  .ph-send { width: 38px; height: 38px; border-radius: 19px; border: 0; background: #2f6f46; color: #fff; font-size: 20px; font-weight: 700; flex-shrink: 0; }
  .ph-send:disabled { opacity: .35; }

  .ph-search { padding: 10px; background: var(--paper); border-bottom: 0.5px solid var(--line-faint); }
  .ph-search input { width: 100%; font-size: 16px; padding: 10px 14px; border-radius: 12px; border: 0.5px solid var(--line-strong, #ccc); background: var(--surface-3); }

  .ph-set { padding: 8px 12px calc(env(safe-area-inset-bottom) + 24px); }
  .ph-set section { background: var(--paper); border-radius: 14px; padding: 14px; margin: 10px 0; display: flex; flex-direction: column; gap: 10px; }
  .ph-set h2 { margin: 0; font-size: 17px; }
  .ph-set p { margin: 0; font-size: 14px; color: #6b665e; line-height: 1.4; }
  .ph-set p.warn { color: var(--danger, #b42318); }
  .ph-set label { display: flex; flex-direction: column; gap: 6px; font-size: 14px; color: #6b665e; }
  .ph-set input:not([type=checkbox]), .ph-set select, .ph-set textarea { font-size: 16px; padding: 10px 12px; border-radius: 10px; border: 0.5px solid var(--line-strong, #ccc); background: var(--surface-3); color: var(--ink); font-family: inherit; }
  .ph-set .ph-check { display: flex; flex-direction: row; align-items: center; gap: 10px; color: var(--ink); font-size: 15px; }
  .ph-set .ph-check input { width: 22px; height: 22px; flex-shrink: 0; }
  .ph-set p.ph-hint { font-size: 13px; margin-top: -4px; }
  .ph-set button.ph-secondary { background: none; color: var(--ink); border: 0.5px solid var(--line-strong, #ccc); }
  .ph-set button.ph-link { background: none; border: 0; padding: 0; color: var(--ink); text-decoration: underline; font-size: 14px; }
  .ph-steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; }
  .ph-steps li { display: flex; gap: 10px; font-size: 14px; }
  .ph-steps li > span:first-child { width: 20px; flex-shrink: 0; text-align: center; color: var(--subtle); }
  .ph-steps li.done > span:first-child { color: #2f6f46; font-weight: 700; }
  .ph-steps li > span:last-child { display: flex; flex-direction: column; gap: 2px; }
  .ph-steps li.done b { font-weight: 500; color: var(--subtle); }
  .ph-steps small { font-size: 13px; color: #6b665e; line-height: 1.35; }
  .ph-set button { min-height: 44px; border: 0; border-radius: 22px; background: var(--ink); color: var(--cream); font-size: 15px; font-weight: 600; }
  .ph-set button:disabled { opacity: .5; }

  .ph-toast { position: fixed; left: 12px; right: 12px; bottom: calc(env(safe-area-inset-bottom) + 70px); z-index: 80; background: var(--ink); color: var(--cream); font-size: 15px; line-height: 1.4; padding: 12px 16px; border-radius: 12px; box-shadow: 0 6px 24px rgba(0,0,0,.25); }
  .ph-toast.err { background: var(--danger-dark, #8a1c12); color: #fff; }
`
