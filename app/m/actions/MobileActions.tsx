'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { ActionsView } from '@/components/actions/ActionsView'

// The action cards on an iPhone. Everything a card does is the shared
// ActionsView / ActionCardView (the same API routes and permissions as the
// dashboard); this page only gives it a phone frame — a header that clears
// the notch, a toast above the home bar — and restyles the cards for touch:
// 44pt buttons, steps that wrap, the Do button full width, 16px text in
// every field so iOS doesn't zoom, and the email composer full screen.

export default function MobileActions() {
  const [pending, setPending] = useState<number | null>(null)
  const [toast, setToast] = useState<{ message: string; error?: boolean } | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const onToast = useCallback((message: string, error?: boolean) => {
    setToast({ message, error })
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => setToast(null), error ? 6000 : 3500)
  }, [])
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  return (
    <div className="mac">
      <header className="mac-head">
        <h1>To do</h1>
        {pending != null && pending > 0 && <span className="mac-n">{pending}</span>}
        <Link href="/dashboard?desktop=1" className="mac-full">Full site</Link>
      </header>
      <ActionsView
        onOpenConversation={threadId => { window.location.href = `/dashboard?thread=${encodeURIComponent(threadId)}` }}
        onToast={onToast}
        onCount={setPending}
      />
      {toast && (
        <div className={`mac-toast${toast.error ? ' err' : ''}`} role="status" onClick={() => setToast(null)}>
          {toast.message}
        </div>
      )}
      <style>{MOBILE_CSS}</style>
    </div>
  )
}

// Scoped under .mac so the dashboard's cards are untouched
const MOBILE_CSS = `
  html, body { background: var(--surface-3); overscroll-behavior-y: none; }
  .mac { height: 100dvh; display: flex; flex-direction: column; font-family: var(--font-dm-sans), 'DM Sans', sans-serif; -webkit-text-size-adjust: 100%; -webkit-tap-highlight-color: transparent; }
  .mac-head { display: flex; align-items: center; gap: 10px; padding: calc(env(safe-area-inset-top) + 10px) 16px 10px; background: var(--ink); color: var(--cream); }
  .mac-head h1 { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: -0.3px; }
  .mac-n { font-size: 13px; font-weight: 700; background: var(--gold); color: var(--ink); border-radius: 12px; padding: 2px 9px; }
  .mac-full { margin-left: auto; font-size: 13px; color: var(--cream); opacity: .75; text-decoration: none; padding: 8px 0 8px 12px; }

  /* Toolbar: tabs full width, stars scroll sideways, + To-do beside them */
  .mac .av { flex: 1; min-height: 0; }
  .mac .mail-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 12px; background: var(--paper); border-bottom: 0.5px solid var(--line-faint); }
  .mac .av-tabs { display: flex; width: 100%; border-radius: 10px; }
  .mac .av-tabs button { flex: 1; font-size: 14px; padding: 10px 6px; min-height: 40px; }
  .mac .av-stars { flex: 1; min-width: 0; margin-left: 0; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; -webkit-overflow-scrolling: touch; }
  .mac .av-stars::-webkit-scrollbar { display: none; }
  .mac .av-stars button { flex-shrink: 0; white-space: nowrap; font-size: 13px; padding: 8px 12px; min-height: 36px; border-color: var(--line-faint); }
  .mac .av-new { font-size: 14px; padding: 8px 14px; min-height: 36px; flex-shrink: 0; }
  .mac .av-list { padding: 12px 10px calc(env(safe-area-inset-bottom) + 72px); overscroll-behavior: contain; -webkit-overflow-scrolling: touch; }
  .mac .mail-empty { padding: 56px 20px; text-align: center; font-size: 15px; color: var(--subtle); }
  .mac .mail-empty.is-error { color: var(--danger); }

  /* The card */
  .mac .ac { font-size: 15px; padding: 14px; border-radius: 12px; margin-bottom: 12px; }
  .mac .ac-head { flex-wrap: wrap; }
  .mac .ac-title { font-size: 16px; line-height: 1.35; }
  .mac .ac-source { white-space: normal; font-size: 13px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; padding: 2px 0; }
  .mac .ac-meta { flex-basis: 100%; gap: 10px; }
  .mac .ac-job { font-size: 12px; padding: 4px 10px; }
  .mac .ac-when { font-size: 12px; }
  .mac .ac-followup, .mac .ac-since, .mac .ac-error, .mac .ac-outcome, .mac .ac-result { font-size: 14px; }
  .mac .ac-summary { font-size: 15px; }
  /* A job's card: the address big, job number and insured under it, time beside;
     What's going on / What needs doing readable at arm's length */
  .mac .ac-place { font-size: 18px; font-weight: 700; line-height: 1.3; letter-spacing: -0.2px; }
  .mac .ac-jobline { font-size: 14px; margin-top: 3px; }
  .mac .ac-jobline a { display: inline-block; padding: 4px 0; }
  .mac .ac-head:has(.ac-place) .ac-titles { flex: 1; min-width: 0; }
  .mac .ac-head:has(.ac-place) .ac-meta { flex-basis: auto; margin-left: auto; padding-top: 3px; }
  .mac .ac-sec { margin-top: 14px; font-size: 12px; }
  .mac .ac-sec + .ac-summary { margin-top: 4px; }
  .mac .ac-task { font-size: 16px; margin-top: 4px; }
  .mac .ac-desk { gap: 8px; margin-top: 10px; }
  .mac .ac-desk li { flex-wrap: wrap; align-items: center; font-size: 15px; padding: 10px 12px; border-radius: 10px; background: var(--surface-2); border: 0.5px solid var(--line-faint); }
  .mac .ac-desk-tag { font-size: 12px; padding: 1px 8px; border-radius: 10px; }
  .mac .ac-desk li > .ac-desk-text { flex: 1 1 60%; min-width: 0; }
  .mac .ac-desk li > .ac-link { margin-left: auto; min-height: 40px; padding: 8px 14px; border: 0.5px solid var(--line-strong); border-radius: 20px; }

  .mac .ac-why button { font-size: 14px; padding: 8px 0; margin: 2px 18px 0 0; }
  .mac .ac-why p { font-size: 14px; }

  /* Steps: big tick, text wraps, Change / Edit drop under it on the right */
  .mac .ac-steps { gap: 8px; }
  .mac .ac-step { padding: 10px 12px; border-radius: 10px; }
  .mac .ac-step-row { flex-wrap: wrap; row-gap: 2px; }
  .mac .ac-step-tick { flex-basis: 100%; align-items: flex-start; gap: 10px; min-height: 32px; }
  .mac .ac-step-tick input { width: 22px; height: 22px; flex-shrink: 0; margin: 0; }
  .mac .ac-step-text { font-size: 15px; line-height: 1.4; padding-top: 1px; }
  .mac .ac-step-status { font-size: 12px; padding-left: 32px; }
  .mac .ac-step-btns { margin-left: auto; gap: 4px; }
  .mac .ac-link { font-size: 15px; padding: 8px 10px; min-height: 36px; }

  /* Buttons: 44pt, Do full width on its own row */
  .mac .ac-btn { font-size: 15px; min-height: 44px; padding: 10px 16px; border-radius: 22px; }
  .mac .ac-foot { gap: 8px; margin-top: 14px; }
  .mac .ac-foot > .ac-btn.primary { flex: 1 1 100%; }
  .mac .ac-foot > .ac-btn:not(.primary) { flex: 1 1 auto; }
  .mac .ac-foot-right { margin-left: 0; width: 100%; gap: 0; justify-content: space-between; }
  .mac .ac-foot-right .ac-btn.ghost { font-size: 14px; padding: 8px 8px; min-height: 40px; }
  .mac .ac-skip { width: 100%; gap: 8px; }
  .mac .ac-skip-q { width: 100%; font-size: 14px; }
  .mac .ac-skip .ac-btn { flex: 1 1 40%; }
  .mac .ac-ask-btns .ac-btn { flex: 1 1 auto; }
  .mac .ac-ask-note { width: 100%; font-size: 13px; }

  /* No zooming into fields on iOS: 16px text in every input */
  .mac input:not([type=checkbox]):not([type=radio]), .mac textarea, .mac select { font-size: 16px !important; }
  .mac textarea { min-height: 88px; }
  /* The card's one Tell IRC box: one line until you type or dictate, Send beside it */
  .mac .tell { gap: 8px; }
  .mac .tell-text { min-height: 44px; padding: 10px 12px; border-radius: 12px; }
  .mac .tell-send { min-height: 44px; padding: 10px 18px; border-radius: 22px; font-size: 15px; }

  /* Pop-ups that are sized for a desk: full width on a phone */
  .mac .cmp-floating, .mac .cmp-floating.min { left: 0; right: 0; bottom: 0; top: env(safe-area-inset-top); width: 100%; max-height: none; border-radius: 0; padding-bottom: env(safe-area-inset-bottom); }
  .mac .cmp-suggest, .mac .cmp-sched, .mac .rm .cmp-suggest { min-width: 0; left: 0; right: 0; }
  .mac .rm-who, .mac .rm .cmp-jobsearch, .mac .acb-text { min-width: 0; flex-basis: 100%; }

  /* Approvals waiting: the text above, Approve / Reject below */
  .mac .ap-row { flex-wrap: wrap; gap: 10px !important; padding: 12px 14px !important; }
  .mac .ap-row > div:first-child { flex: 1 1 100% !important; }
  .mac .ap-row > div:first-child > div:first-child { font-size: 15px !important; }
  .mac .ap-row > div:first-child > div:last-child { font-size: 12px !important; }
  .mac .ap-row > button { flex: 1; min-height: 44px; font: inherit; font-size: 15px; color: var(--ink); background: var(--paper); border: 0.5px solid var(--line-strong); border-radius: 22px; }
  .mac .ap-row > button.ai-btn-confirm { color: var(--cream); background: var(--ink); border-color: var(--ink); font-weight: 600; }
  .mac .ap-row > button:disabled { opacity: .55; }

  .mac-toast { position: fixed; left: 12px; right: 12px; bottom: calc(env(safe-area-inset-bottom) + 12px); z-index: 80; background: var(--ink); color: var(--cream); font-size: 15px; line-height: 1.4; padding: 12px 16px; border-radius: 12px; box-shadow: 0 6px 24px rgba(0,0,0,.25); }
  .mac-toast.err { background: var(--danger-dark); color: #fff; }

  @media (hover: none) {
    .mac .av-stars button:hover, .mac .av-new:hover { background: inherit; }
  }
`
