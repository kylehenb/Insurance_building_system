import type { Metadata, Viewport } from 'next'
import { redirect } from 'next/navigation'
import { getUser } from '@/lib/supabase/get-user'
import PhoneApp from './PhoneApp'

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: '#1a1a1a',
}

export const metadata: Metadata = {
  title: 'IRC Phone',
  manifest: '/phone.webmanifest',
  icons: { apple: '/phone-apple-icon.png' },
  // Added to the iPhone Home Screen it opens full screen, like an app, and can get notifications
  appleWebApp: { capable: true, title: 'IRC Phone', statusBarStyle: 'black-translucent' },
}

// The business phone on an iPhone (tech spec §29): texts and calls on the
// office's number, every one on its job. Calls ring people's own phones;
// this is where they text, start calls, see missed calls and voicemails,
// and get notifications.
export default async function PhonePage({ searchParams }: { searchParams: Promise<{ c?: string | string[] }> }) {
  const userData = await getUser()
  if (!userData?.session) redirect('/login')
  if (!userData.user || !userData.tenant_id) redirect('/auth/new-user')
  const c = (await searchParams).c
  return <PhoneApp vapidKey={process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? ''} initialNumber={typeof c === 'string' && c ? c : null} />
}
