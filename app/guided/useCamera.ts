import { useCallback, useEffect, useRef, useState } from 'react'
import { Camera, type Lens } from '@/lib/guided-voice/camera'

/** The camera behind the questions: on while they're up, off when the phone is locked or put away. */
export function useCamera() {
  const video = useRef<HTMLVideoElement>(null)
  const [state, setState] = useState<'starting' | 'on' | 'blocked'>('starting')
  const [lens, setLens] = useState<Lens | null>(null)
  const current = useRef<Camera | null>(null)

  useEffect(() => {
    const camera = current.current = new Camera(setLens)
    let over = false
    let lock: WakeLockSentinel | null = null
    const start = async () => {
      camera.close()
      setState('starting')
      camera.video = video.current
      navigator.wakeLock?.request('screen').then(l => { if (over || document.hidden) void l.release(); else lock = l }, () => {})
      const on = await camera.open()
      if (!over && !document.hidden) setState(on ? 'on' : 'blocked')
    }
    const stop = () => { camera.close(); void lock?.release(); lock = null }
    const onChange = () => { if (document.hidden) stop(); else void start() }
    void start()
    document.addEventListener('visibilitychange', onChange)
    return () => { over = true; document.removeEventListener('visibilitychange', onChange); stop() }
  }, [])

  const take = useCallback(async (): Promise<File | null> => {
    const canvas = current.current?.grab()
    const blob = canvas && await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.95))
    if (canvas) canvas.width = canvas.height = 0
    return blob ? new File([blob], 'photo.jpg', { type: 'image/jpeg' }) : null
  }, [])
  const switchLens = useCallback((l: Lens) => void current.current?.useLens(l), [])

  return { video, state, lens, take, switchLens }
}
