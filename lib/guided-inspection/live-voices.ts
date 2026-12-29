// The live AI's voice (tech spec §32): Australian ones from Google's voice library.
import { logError } from '@/lib/health/errors'

export type LiveVoice = { id: string; name: string; about: string; male: boolean }
/** Male, one of Google's main voices, and always there. Speaks with the accent asked for. */
export const FALLBACK_VOICE = 'Charon'

let kept: { at: number; voices: LiveVoice[] } | null = null

/** Google's list, in either way it writes names. Men first, the conversational ones before the rest. */
export function readVoices(reply: unknown): LiveVoice[] {
  const list = (reply as { voices?: unknown } | null)?.voices
  if (!Array.isArray(list)) return []
  const text = (v: Record<string, unknown>, ...keys: string[]) => String(keys.map(k => v[k]).find(x => typeof x === 'string') ?? '')
  return (list as Record<string, unknown>[]).flatMap(v => {
    const id = text(v, 'id')
    if (!/^[\w-]{1,80}$/.test(id)) return []
    const male = text(v, 'gender').toLowerCase() === 'male'
    const chat = /conversation/i.test(JSON.stringify(v.contexts ?? v.context ?? ''))
    const high = text(v, 'pitch').toLowerCase() === 'high'
    return [{ voice: { id, name: text(v, 'display_name', 'displayName') || id, about: text(v, 'description').slice(0, 120), male }, rank: (male ? 0 : 4) + (chat ? 0 : 2) + (high ? 1 : 0) }]
  }).sort((a, b) => a.rank - b.rank).map(x => x.voice)
}

export async function australianVoices(apiKey: string): Promise<LiveVoice[]> {
  if (kept && Date.now() - kept.at < 86_400_000) return kept.voices
  try {
    const q = new URLSearchParams({ language_code: 'en-AU', type: 'prebuilt', page_size: '100' })
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/voices?${q}`, { headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(5000) })
    if (!res.ok) throw new Error(`Google's voice list: ${res.status} ${(await res.text()).slice(0, 300)}`)
    const voices = readVoices(await res.json())
    if (!voices.length) throw new Error('Google listed no Australian voices')
    kept = { at: Date.now(), voices }
    return voices
  } catch (err) {
    // The call still works, in the fallback voice
    await logError('guided-live', err)
    return []
  }
}
