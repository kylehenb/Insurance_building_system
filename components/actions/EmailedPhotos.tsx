'use client'

import { useEffect, useState } from 'react'
import { attachmentUrl, type MailMessage } from '@/lib/mail/message'
import { isPhotoAttachment, looksLikeLogo } from '@/lib/photos/email-photo-rules'

// The photos an email step passes on (send_email's attach_email_photos):
// those in the conversation's incoming emails, shown before it goes, leaving
// out logos by the same rule the save uses. An iPhone's HEIC, which most
// browsers can't show, is listed by name.

type Shown = { key: string; url: string; filename: string; mimeType: string }

export function EmailedPhotos({ from, sent }: { from: Record<string, unknown>; sent: boolean }) {
  const threadId = typeof from.conversation_id === 'string' && !from.message_id ? from.conversation_id : null
  const some = Array.isArray(from.photos) && from.photos.length > 0
  const list = !!threadId && !some && !sent
  const [photos, setPhotos] = useState<Shown[] | null>(null)
  const [logos, setLogos] = useState<Set<string>>(new Set())
  const [unshown, setUnshown] = useState<Set<string>>(new Set())

  useEffect(() => {
    if (!list) return
    let cancelled = false
    fetch(`/api/mail/threads/${threadId}`)
      .then(async r => { if (!r.ok) throw new Error('not loaded'); return await r.json() as { messages: MailMessage[] } })
      .then(t => {
        if (cancelled) return
        setPhotos(t.messages
          .filter(m => !m.labelIds.some(l => l === 'SENT' || l === 'DRAFT'))
          .flatMap(m => m.attachments.filter(a => a.attachmentId && isPhotoAttachment(a)).map((a, i) => ({ key: `${m.id}-${i}`, url: attachmentUrl(m.id, a), filename: a.filename, mimeType: a.mimeType }))))
      })
      .catch(() => { /* the line below still says what will go */ })
    return () => { cancelled = true }
  }, [list, threadId])

  const going = photos?.filter(p => !logos.has(p.key)) ?? null
  if (going && !going.length) return <div className="es-note" style={{ color: 'var(--danger-dark)' }}>📎 No photos were found in this conversation to attach.</div>
  const add = (set: typeof setLogos, key: string) => set(s => new Set(s).add(key))
  return (
    <div className="es-note">
      📎 {sent ? 'The emailed photos, saved on the job' : some ? `The emailed photos ${(from.photos as unknown[]).map(String).join(', ')}, saved to the job when this goes` : 'The emailed photos, saved to the job when this goes'}
      {going && going.length > 0 && ` (${going.length})`}
      {going && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
          {going.map(p => (
            <a key={p.key} href={p.url} target="_blank" rel="noreferrer" title={p.filename} style={{ color: 'var(--ink)' }}>
              {unshown.has(p.key) ? p.filename : (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={p.url} alt={p.filename} style={{ height: 56, maxWidth: 90, objectFit: 'cover', borderRadius: 4, border: '0.5px solid var(--line)' }}
                  onError={() => add(setUnshown, p.key)}
                  onLoad={e => { const { naturalWidth: width, naturalHeight: height } = e.currentTarget; if (width && looksLikeLogo({ width, height, mimeType: p.mimeType })) add(setLogos, p.key) }} />
              )}
            </a>
          ))}
        </div>
      )}
    </div>
  )
}
