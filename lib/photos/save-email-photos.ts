import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import sharp from 'sharp'
import type { Database } from '@/lib/supabase/database.types'
import { ImageError, jpegName } from '@/lib/images/downscale'

// Putting photos someone emailed in on a job: the same photos row and storage
// folder as an upload on the Photos tab, so they show there, print in the
// photos PDF and can be attached to an email. Used by the voice connector's
// save_email_photos.
//
// The photos bucket only takes JPEG, PNG, GIF and WebP, and browsers and
// insurers can't open an iPhone's HEIC, so anything else is saved as JPEG.

const BUCKET = 'photos'
const PHOTO_EXTENSIONS = /\.(jpe?g|jfif|png|webp|gif|hei[cf]|avif|tiff?|bmp)$/i
/** HEVC-coded HEIF brands: sharp's build can't decode these */
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'])
const CONVERTED_MAX_EDGE = 4096
const CONVERTED_QUALITY = 88
const KEPT: Record<string, { mimeType: string; ext: string }> = {
  jpeg: { mimeType: 'image/jpeg', ext: 'jpg' },
  png: { mimeType: 'image/png', ext: 'png' },
  webp: { mimeType: 'image/webp', ext: 'webp' },
}

/** Could the attachment be a photo? By type or, as mail apps often send "application/octet-stream", by name. */
export function isPhotoAttachment(a: { filename: string; mimeType: string }): boolean {
  const mime = a.mimeType.toLowerCase().split(';')[0].trim()
  if (mime === 'image/svg+xml') return false
  return mime.startsWith('image/') || PHOTO_EXTENSIONS.test(a.filename)
}

export interface PreparedEmailPhoto {
  filename: string
  mimeType: string
  ext: string
  content: Buffer
  width: number
  height: number
}

/** The photo as it's stored: JPEG, PNG and WebP untouched, anything else as a JPEG. Throws ImageError. */
export async function prepareEmailPhoto(file: { filename: string; content: Buffer }): Promise<PreparedEmailPhoto> {
  const { filename, content } = file
  try {
    let image: sharp.Sharp
    if (content.toString('latin1', 4, 8) === 'ftyp' && HEIC_BRANDS.has(content.toString('latin1', 8, 12))) {
      const { default: decode } = await import('heic-decode')
      const raw = await decode({ buffer: content }) // already upright
      image = sharp(Buffer.from(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength), { raw: { width: raw.width, height: raw.height, channels: 4 } })
    } else {
      const meta = await sharp(content, { failOn: 'none' }).metadata()
      const kept = KEPT[meta.format ?? '']
      if (kept && meta.width && meta.height) return { filename, ...kept, content, width: meta.width, height: meta.height }
      image = sharp(content, { failOn: 'none' }).rotate()
    }
    const { data, info } = await image
      .resize({ width: CONVERTED_MAX_EDGE, height: CONVERTED_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' })
      .jpeg({ quality: CONVERTED_QUALITY })
      .toBuffer({ resolveWithObject: true })
    return { filename: jpegName(filename), ...KEPT.jpeg, content: data, width: info.width, height: info.height }
  } catch (err) {
    throw new ImageError(`Couldn't open the image (${err instanceof Error ? err.message : 'unknown format'})`)
  }
}

/**
 * An email signature's logo, icon or banner rather than a photo: tiny, very
 * wide, or a smallish graphic (PNG). A photo mailed at a phone's "small" size
 * (320 × 240 JPEG) still counts as a photo.
 */
export function looksLikeLogo(p: Pick<PreparedEmailPhoto, 'width' | 'height' | 'mimeType'>): boolean {
  const short = Math.min(p.width, p.height)
  const long = Math.max(p.width, p.height)
  return short < (p.mimeType === 'image/png' ? 400 : 200) || long / short > 3
}

export interface SavedEmailPhoto {
  photoId: string
  filename: string
  /** It was on the job from before (the same image), so it wasn't added again */
  already: boolean
}

/**
 * Adds a photo to the job. The storage name comes from the image itself, so
 * the same photo sent twice, or saved twice, is on the job once.
 */
export async function saveEmailPhoto(
  db: SupabaseClient<Database>,
  tenantId: string,
  jobId: string,
  photo: PreparedEmailPhoto,
  label: string | null,
): Promise<SavedEmailPhoto> {
  const hash = createHash('sha256').update(photo.content).digest('hex').slice(0, 32)
  const path = `${tenantId}/${jobId}/email-${hash}.${photo.ext}`

  const { data: existing, error: findErr } = await db.from('photos').select('id, file_name')
    .eq('tenant_id', tenantId).eq('job_id', jobId).eq('storage_path', path).limit(1)
  if (findErr) throw findErr
  if (existing?.[0]) return { photoId: existing[0].id, filename: existing[0].file_name ?? photo.filename, already: true }

  // upsert: a photo since taken off the job may have left its file behind
  const { error: upErr } = await db.storage.from(BUCKET).upload(path, photo.content, { contentType: photo.mimeType, upsert: true })
  if (upErr) throw upErr
  const { data: row, error } = await db.from('photos').insert({
    tenant_id: tenantId, job_id: jobId, storage_path: path, file_name: photo.filename, label,
    mime_type: photo.mimeType, size_bytes: photo.content.length,
  }).select('id').single()
  if (error) {
    await db.storage.from(BUCKET).remove([path])
    throw error
  }
  return { photoId: row.id, filename: photo.filename, already: false }
}
