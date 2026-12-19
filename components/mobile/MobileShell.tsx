import Link from 'next/link'
import { MobileTabBar } from './MobileTabBar'
import { MOBILE_BASE_CSS } from './styles'

// The phone frame for the /m pages (tech spec §29): a dark header that clears
// the notch (a back link, the title, something on the right), the page, and
// the tab bar above the home bar. Server-rendered; only the tab bar is a
// client component.

export function MobileShell({ title, back, right, children }: {
  title: string
  /** Where the back arrow goes; none on a tab's own page */
  back?: string
  right?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="mp">
      <header className="mp-head">
        {back && <Link href={back} className="mp-back" aria-label="Back">‹</Link>}
        <h1>{title}</h1>
        {right && <div className="mp-right">{right}</div>}
      </header>
      <main className="mp-main">{children}</main>
      <MobileTabBar />
      <style>{MOBILE_BASE_CSS}</style>
    </div>
  )
}
