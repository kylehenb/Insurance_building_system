import type { Metadata, Viewport } from 'next'
import Guided from './Guided'
import './guided.css'

// Guided inspections (tech spec §32). One page for every job, opened as
// /guided?job=<inspection id>, so the phone can keep a copy that opens with no
// signal (public/guided-sw.js). It holds nothing private: the job comes from
// /api/guided, signed in, and stays on the phone.

export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover', themeColor: '#1a1a1a' }

export const metadata: Metadata = {
  title: 'Inspection',
  description: 'Guided inspection',
  manifest: '/guided.webmanifest',
  icons: { apple: '/phone-apple-icon.png' },
  appleWebApp: { capable: true, title: 'Inspections', statusBarStyle: 'black-translucent' },
}

export default function GuidedPage() {
  return <Guided />
}
