'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'

// The phone's tab bar: To do (the action cards), Jobs, Phone (texts and
// calls on the business number, with what's waiting), Schedule, More (Bills
// is there). 49pt tall like iOS's, above the home bar.

const TABS: { href: string; label: string; icon: React.ReactNode }[] = [
  { href: '/m/actions', label: 'To do', icon: <><path d="M4 6.5l1.6 1.6L8.8 5" /><path d="M11 6.5h5M4 12.5l1.6 1.6 3.2-3.1M11 12.5h5" /></> },
  { href: '/m/jobs', label: 'Jobs', icon: <><rect x="4" y="3" width="12" height="14" rx="2" /><path d="M7 7h6M7 10h6M7 13h4" /></> },
  { href: '/m/phone', label: 'Phone', icon: <path d="M6.2 2.8l2 3.4-1.5 1.6a9.5 9.5 0 004.5 4.5l1.6-1.5 3.4 2-1 2.6c-.3.6-1 1-1.6.9C8.5 15.6 4.4 11.5 3.7 6.4c-.1-.7.3-1.3.9-1.6z" /> },
  { href: '/m/schedule', label: 'Schedule', icon: <><rect x="3" y="4" width="14" height="13" rx="2" /><path d="M6.5 2.5v3M13.5 2.5v3M3 8.5h14" /></> },
  { href: '/m/more', label: 'More', icon: <><circle cx="5" cy="10" r="1.2" /><circle cx="10" cy="10" r="1.2" /><circle cx="15" cy="10" r="1.2" /></> },
]

export function MobileTabBar() {
  const path = usePathname() ?? ''
  const waiting = usePhoneWaiting()
  return (
    <nav className="mp-tabs" aria-label="Sections">
      {TABS.map(t => {
        const on = path === t.href || path.startsWith(`${t.href}/`)
        const badge = t.href === '/m/phone' && waiting > 0 ? waiting : null
        return (
          <Link key={t.href} href={t.href} className={on ? 'on' : ''} aria-current={on ? 'page' : undefined}>
            <span className="mp-tab-icon">
              <svg viewBox="0 0 20 20" width="24" height="24" aria-hidden="true">{t.icon}</svg>
              {badge && <span className="mp-tab-badge" aria-label={`${badge} waiting`}>{badge > 9 ? '9+' : badge}</span>}
            </span>
            <span>{t.label}</span>
          </Link>
        )
      })}
    </nav>
  )
}

/** Conversations waiting on the business phone: on open, every minute, and when a notification arrives */
function usePhoneWaiting(): number {
  const [n, setN] = useState(0)
  useEffect(() => {
    const load = () => fetch('/api/phone/unread', { credentials: 'include' })
      .then(r => (r.ok ? r.json() : { count: 0 }))
      .then((d: { count?: number }) => setN(d.count ?? 0))
      .catch(() => {})
    void load()
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load() }, 60000)
    const onMsg = (e: MessageEvent) => { if (e.data?.type === 'phone-push' || e.data?.type === 'phone-read') void load() }
    navigator.serviceWorker?.addEventListener('message', onMsg)
    window.addEventListener('phone-read', load)
    return () => { clearInterval(t); navigator.serviceWorker?.removeEventListener('message', onMsg); window.removeEventListener('phone-read', load) }
  }, [])
  return n
}
