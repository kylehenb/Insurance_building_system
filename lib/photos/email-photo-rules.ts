// Which of an email's attachments are photos worth keeping. Pure — safe for
// client code: an action card shows the photos an email step will attach by
// the same rules the save uses (lib/photos/save-email-photos.ts).

const PHOTO_EXTENSIONS = /\.(jpe?g|jfif|png|webp|gif|hei[cf]|avif|tiff?|bmp)$/i

/** Could the attachment be a photo? By type or, as mail apps often send "application/octet-stream", by name. */
export function isPhotoAttachment(a: { filename: string; mimeType: string }): boolean {
  const mime = a.mimeType.toLowerCase().split(';')[0].trim()
  if (mime === 'image/svg+xml') return false
  return mime.startsWith('image/') || PHOTO_EXTENSIONS.test(a.filename)
}

/**
 * An email signature's logo, icon or banner rather than a photo: tiny, very
 * wide, or a smallish graphic (PNG). A photo mailed at a phone's "small" size
 * (320 × 240 JPEG) still counts as a photo.
 */
export function looksLikeLogo(p: { width: number; height: number; mimeType: string }): boolean {
  const short = Math.min(p.width, p.height)
  const long = Math.max(p.width, p.height)
  return short < (p.mimeType === 'image/png' ? 400 : 200) || long / short > 3
}
