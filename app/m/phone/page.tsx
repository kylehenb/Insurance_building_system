import { mobileUser } from '@/lib/mobile/page-user'
import PhoneApp from './PhoneApp'

// The business phone in the phone view (tech spec §30): texts and calls on
// the office's number, every one on its job. Calls ring people's own phones;
// this is where they text, start calls, see missed calls and voicemails, and
// turn on notifications. ?c=<number> opens a conversation, &job=<id> files a
// first text on that job (the Text button on a job).
export default async function PhonePage({ searchParams }: { searchParams: Promise<{ c?: string | string[]; job?: string | string[] }> }) {
  await mobileUser()
  const { c, job } = await searchParams
  return (
    <PhoneApp
      vapidKey={process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? ''}
      initialNumber={typeof c === 'string' && c ? c : null}
      initialJob={typeof job === 'string' && /^[0-9a-f-]{36}$/i.test(job) ? job : null}
    />
  )
}
