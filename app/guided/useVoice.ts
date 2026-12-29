'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { loadVoice, type Voice } from '@/lib/guided-voice/files'
import { DOWNLOADS, VOICE_FILES } from '@/lib/guided-voice/protocol'
import { GUIDED_FILES, startListener } from './call'

export type VoiceState = 'checking' | 'needed' | 'getting' | 'starting' | 'ready'
export const VOICE_MB = 63
// The voice test's own recordings aren't used here
const FILES = [...DOWNLOADS.filter(f => !f.startsWith('voice.')).map(f => VOICE_FILES + f), `${GUIDED_FILES}voice.json`, `${GUIDED_FILES}voice.bin`]

/** The voice and speech files: on the phone or not, fetched once, and started ahead of the call. */
export function useVoice() {
  const [state, setState] = useState<VoiceState>('checking')
  const [progress, setProgress] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  const ready = useRef<{ worker: Worker; voice: Voice } | null>(null)

  const load = useCallback(async () => {
    setState('starting')
    try {
      const [worker, voice] = await Promise.all([startListener(), loadVoice(GUIDED_FILES)])
      ready.current = { worker, voice }
      setState('ready')
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'The voice would not start. Close this page and open it again.')
      setState('needed')
    }
  }, [])

  const get = useCallback(async () => {
    setProblem(null)
    setProgress(0)
    setState('getting')
    try {
      const sw = (await navigator.serviceWorker.ready).active
      const result = await new Promise<string>(resolve => {
        const { port1, port2 } = new MessageChannel()
        port1.onmessage = e => { if (e.data.type === 'progress') setProgress(e.data.done / e.data.total); else resolve(e.data.type) }
        sw?.postMessage({ type: 'voice', files: FILES }, [port2])
      })
      if (result !== 'done') throw new Error()
    } catch {
      setProblem('The download stopped. Check your signal and try again. It carries on from where it got to.')
      setState('needed')
      return
    }
    await load()
  }, [load])

  useEffect(() => {
    let gone = false
    const check = async () => {
      const kept = 'caches' in window ? await Promise.all(FILES.map(f => caches.match(f))) : []
      if (gone) return
      if (kept.length && kept.every(Boolean)) await load()
      else setState('needed')
    }
    check().catch(() => setState('needed'))
    return () => { gone = true; ready.current?.worker.terminate(); ready.current = null }
  }, [load])

  return { state, progress, problem, get, loaded: ready }
}
