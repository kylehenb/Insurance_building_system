import type { Metadata, Viewport } from 'next'
import VoiceTest from './VoiceTest'

// The offline voice test (tech spec §31): one wet room, asked and answered
// aloud with no signal. Nothing is sent or saved to IRC. The page is the same
// for everyone, so the phone can keep a copy (public/voice-test-sw.js).

export const viewport: Viewport = { width: 'device-width', initialScale: 1, viewportFit: 'cover', themeColor: '#1a1a1a' }

export const metadata: Metadata = {
  title: 'Voice test',
  description: 'Offline guided inspection voice test',
  manifest: '/voice-test/voice-test.webmanifest',
  icons: { apple: '/phone-apple-icon.png' },
  appleWebApp: { capable: true, title: 'Voice test', statusBarStyle: 'black-translucent' },
}

export default function VoiceTestPage() {
  return <VoiceTest />
}
