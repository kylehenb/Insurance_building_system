import type { Metadata, Viewport } from 'next'
import { redirect } from 'next/navigation'
import { getUser } from '@/lib/supabase/get-user'
import MobileActions from './MobileActions'

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  // Draw under the iPhone notch and home bar; the page pads itself with the safe areas
  viewportFit: 'cover',
  themeColor: '#1a1a1a',
}

export const metadata: Metadata = {
  title: 'IRC — To do',
  // Added to the iPhone Home Screen it opens full screen, like an app
  appleWebApp: { capable: true, title: 'IRC To do', statusBarStyle: 'black-translucent' },
}

// Phone-optimised action cards — the same cards, steps and buttons as the
// dashboard's Action cards view (components/actions), laid out for one hand
// on an iPhone. Phones opening /dashboard land here (proxy.ts).
export default async function MobileActionsPage() {
  const userData = await getUser()
  if (!userData?.session) redirect('/login')
  if (!userData.user || !userData.tenant_id) redirect('/auth/new-user')

  return <MobileActions />
}
