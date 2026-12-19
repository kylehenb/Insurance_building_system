import type { Metadata, Viewport } from 'next'

// Every phone page (/m, tech spec §29): drawn under the notch and home bar
// (each page pads itself with the safe areas), and opened full screen when
// added to the iPhone Home Screen.

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#1a1a1a',
}

export const metadata: Metadata = {
  title: 'IRC',
  appleWebApp: { capable: true, title: 'IRC', statusBarStyle: 'black-translucent' },
}

export default function MobileLayout({ children }: { children: React.ReactNode }) {
  return children
}
