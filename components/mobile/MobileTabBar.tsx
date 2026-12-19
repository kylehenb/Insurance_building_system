'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'

// The phone's tab bar: To do (the action cards), Jobs, Bills, Schedule, More.
// 49pt tall like iOS's, above the home bar.

const TABS: { href: string; label: string; icon: React.ReactNode }[] = [
  { href: '/m/actions', label: 'To do', icon: <><path d="M4 6.5l1.6 1.6L8.8 5" /><path d="M11 6.5h5M4 12.5l1.6 1.6 3.2-3.1M11 12.5h5" /></> },
  { href: '/m/jobs', label: 'Jobs', icon: <><rect x="4" y="3" width="12" height="14" rx="2" /><path d="M7 7h6M7 10h6M7 13h4" /></> },
  { href: '/m/bills', label: 'Bills', icon: <><path d="M5 2.8h10v14.4l-2-1.3-1.7 1.3-1.6-1.3-1.7 1.3L6.3 16 5 17.2z" /><path d="M8 7h4.5M8 10h4.5" /></> },
  { href: '/m/schedule', label: 'Schedule', icon: <><rect x="3" y="4" width="14" height="13" rx="2" /><path d="M6.5 2.5v3M13.5 2.5v3M3 8.5h14" /></> },
  { href: '/m/more', label: 'More', icon: <><circle cx="5" cy="10" r="1.2" /><circle cx="10" cy="10" r="1.2" /><circle cx="15" cy="10" r="1.2" /></> },
]

export function MobileTabBar() {
  const path = usePathname() ?? ''
  return (
    <nav className="mp-tabs" aria-label="Sections">
      {TABS.map(t => {
        const on = path === t.href || path.startsWith(`${t.href}/`)
        return (
          <Link key={t.href} href={t.href} className={on ? 'on' : ''} aria-current={on ? 'page' : undefined}>
            <svg viewBox="0 0 20 20" width="24" height="24" aria-hidden="true">{t.icon}</svg>
            <span>{t.label}</span>
          </Link>
        )
      })}
    </nav>
  )
}
