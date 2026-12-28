'use client'

import { useEffect, useRef } from 'react'
import type { SavedPhoto } from './store'

/** A saved photo. Its address is let go when it leaves the screen, so a hundred photos don't fill the phone's memory. */
export function Thumb({ photo, full = false }: { photo: SavedPhoto; full?: boolean }) {
  const img = useRef<HTMLImageElement>(null)
  const blob = full ? photo.file : photo.thumb ?? photo.file
  useEffect(() => {
    const url = URL.createObjectURL(blob)
    if (img.current) img.current.src = url
    return () => URL.revokeObjectURL(url)
  }, [blob])
  // eslint-disable-next-line @next/next/no-img-element -- kept on the phone, not a file on the site
  return <img ref={img} className={full ? 'gi-full' : 'gi-thumb'} alt={photo.note || 'Photo'} />
}
