import { redirect } from 'next/navigation'

// The phone app moved into the phone view (/m/phone, tech spec §30); old links and Home Screen icons land there
export default async function OldPhonePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(await searchParams)) if (typeof v === 'string') q.set(k, v)
  redirect(`/m/phone${q.size ? `?${q}` : ''}`)
}
