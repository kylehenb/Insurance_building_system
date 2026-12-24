import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { emailAttachments, type AttachmentSource } from '@/lib/mcp/tools/attachments'
import { isToolResult, jobFromArgs } from '@/lib/mcp/tools/excess'
import { AttachmentReadError } from '@/lib/attachments/read'
import { ImageError } from '@/lib/images/downscale'
import { listJobAttachables } from '@/lib/mail/job-files'
import { resolvePhotoRefs } from '@/lib/mail/job-refs'
import { isPhotoAttachment, looksLikeLogo } from '@/lib/photos/email-photo-rules'
import { prepareEmailPhoto, saveEmailPhoto } from '@/lib/photos/save-email-photos'
import { permissionLevel } from '@/lib/permissions/resolve'
import { logError } from '@/lib/health/errors'

// Photos someone emailed in (a trade's completion photos), put on the job's
// Photos tab so they can be sent on with the email tools' attach_photos /
// attach_photos_pdf — or in one go: send_email / save_draft's
// attach_email_photos saves them and attaches exactly those, which is how an
// action card passes them on (its steps are written before any has run, so
// they can't know the photos' numbers).

const MAX_LABEL_CHARS = 120
const TINY_BYTES = 20_000

const plural = (n: number) => `${n} photo${n === 1 ? '' : 's'}`

/** "66-69, 72" — as attach_photos takes them */
function ranges(numbers: number[]): string {
  const out: string[] = []
  const sorted = [...numbers].sort((a, b) => a - b)
  for (let i = 0; i < sorted.length; i++) {
    const from = sorted[i]
    while (sorted[i + 1] === sorted[i] + 1) i++
    out.push(from === sorted[i] ? `${from}` : `${from}-${sorted[i]}`)
  }
  return out.join(', ')
}

interface CollectedPhotos {
  subject: string
  label: string | null
  /** photo_ids now on the job, in the email's order */
  ids: string[]
  added: string[]
  already: string[]
  /** File names left out as logos or icons */
  logos: string[]
  failed: string[]
  /** The email's attachments that aren't photos */
  others: string[]
  fromStoredCopy: boolean
}

/** Saves an email's (or conversation's) photos to the job; nothing is saved when a photo asked for isn't there. */
async function collectEmailPhotos(args: Record<string, unknown>, ctx: McpContext, job: { id: string; job_number: string }): Promise<CollectedPhotos | McpToolResult> {
  const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim().slice(0, MAX_LABEL_CHARS) : null
  const refs = (Array.isArray(args.photos) ? args.photos : []).filter((r): r is string => typeof r === 'string' && !!r.trim())
  const everything = !refs.length || refs.some(r => /^all(?: (?:the )?photos?)?$/i.test(r.trim()))

  // Gmail's copy first: the stored one leaves out types its bucket refuses, HEIC among them
  const email = await emailAttachments(args, ctx, { gmailFirst: true })
  if (isToolResult(email)) return email
  const { subject, attachments } = email
  const unread = email.missing.filter(isPhotoAttachment).map(a => a.filename)

  let chosen: AttachmentSource[]
  if (everything) {
    chosen = attachments.filter(isPhotoAttachment)
  } else {
    // "image001" is that file, not image number 1
    const byName = refs.map(r => attachments.find(a => a.filename.replace(/\.[a-z0-9]{2,5}$/i, '').toLowerCase() === r.trim().toLowerCase())?.filename ?? r)
    const { items, unmatched } = resolvePhotoRefs(attachments.map((a, i) => ({ id: String(i), label: null, name: a.filename, source: a })), byName)
    const notPhotos = items.filter(x => !isPhotoAttachment(x.source)).map(x => x.name)
    if (unmatched.length || notPhotos.length) {
      return {
        text: [
          unmatched.length ? `Not in "${subject}": ${unmatched.join(', ')}.` : '',
          notPhotos.length ? `Not a photo: ${notPhotos.join(', ')}.` : '',
          `Nothing saved. The attachments are: ${attachments.map((a, i) => `${i + 1}. ${a.filename}`).join('; ') || 'none'}.`,
        ].filter(Boolean).join(' '),
        isError: true,
      }
    }
    chosen = items.map(x => x.source)
  }

  const ids: string[] = []
  const added: string[] = []
  const already: string[] = []
  const logos: string[] = []
  const failed = [...unread]
  for (const a of chosen) {
    let bytes = Infinity
    try {
      const content = await a.load()
      bytes = content.length
      const photo = await prepareEmailPhoto({ filename: a.filename, content })
      if (everything && looksLikeLogo(photo)) { logos.push(a.filename); continue }
      const saved = await saveEmailPhoto(ctx.supabase, ctx.tenantId, job.id, photo, label)
      if (ids.includes(saved.photoId)) continue
      ids.push(saved.photoId)
      ;(saved.already ? already : added).push(saved.photoId)
    } catch (err) {
      // Outlook signatures carry tiny drawings (.emz) nothing can open: not a photo that's missing
      if (everything && err instanceof ImageError && bytes < TINY_BYTES) { logos.push(a.filename); continue }
      // One bad photo doesn't lose the rest
      if (!(err instanceof ImageError || err instanceof AttachmentReadError)) {
        await logError('save-email-photos', err, { tenantId: ctx.tenantId, jobId: job.id })
      }
      failed.push(a.filename)
    }
  }
  return {
    subject, label, ids, added, already, logos: [...new Set(logos)], failed,
    others: attachments.filter(a => !isPhotoAttachment(a)).map(a => a.filename),
    fromStoredCopy: !!email.fromStoredCopy,
  }
}

const logoNote = (logos: string[]) => (logos.length ? `Left out as logos or icons: ${logos.join(', ')} (name them in photos to save them anyway).` : '')

/** More than this go as one photos PDF rather than a file each, unless told which */
const MAX_AS_FILES = 10

/** send_email and save_draft's shortcut: an email's photos, saved to the job and attached */
export const EMAIL_PHOTOS_PROPERTY = {
  attach_email_photos: {
    type: 'object',
    description: [
      'Passes on photos someone emailed in, in one step: saves the photos in that conversation or email to job_number\'s Photos tab (once each, logos left out) and attaches exactly those.',
      'Use it when the user asks to send a trade\'s emailed photos on to the insurer or anyone else and they may not be on the job yet; no save_email_photos first.',
      'Only when the user asks for the photos to be passed on. Write a new email to the person rather than forwarding the trade\'s, unless asked to forward it.',
    ].join(' '),
    properties: {
      conversation_id: { type: 'string', description: 'The conversation the photos came in (every incoming email in it).' },
      message_id: { type: 'string', description: 'Or one email only, from read_conversation.' },
      photos: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Only these file names or attachment numbers. Leave out for all of them.' },
      as: { type: 'string', enum: ['files', 'pdf'], description: `files: one image each. pdf: one photos PDF. Default files up to ${MAX_AS_FILES} photos, else pdf.` },
      label: { type: 'string', description: 'A caption for them on the job, only if the user gives one.' },
    },
    additionalProperties: false,
  },
} as const

const emailPhotosOf = (args: Record<string, unknown>) =>
  (args.attach_email_photos && typeof args.attach_email_photos === 'object' && !Array.isArray(args.attach_email_photos) ? args.attach_email_photos as Record<string, unknown> : null)

export const hasEmailPhotos = (args: Record<string, unknown>): boolean => !!emailPhotosOf(args)

/**
 * Carries out attach_email_photos: saves the photos to the job, and returns
 * the email's arguments naming them by photo_id in attach_photos or
 * attach_photos_pdf, with a note of anything left out. An error if any photo
 * couldn't be had, so an email never goes without one unnoticed. Safe to
 * repeat: photos already saved are used as they are.
 */
export async function attachEmailPhotos(args: Record<string, unknown>, ctx: McpContext, job: { id: string; job_number: string }): Promise<{ args: Record<string, unknown>; note: string } | McpToolResult> {
  const { attach_email_photos: _ref, ...rest } = args
  const ref = emailPhotosOf(args)
  if (!ref) return { args: rest, note: '' }
  if (await permissionLevel(ctx.tenantId, ctx.userId, 'orders.manage', ctx.supabase) !== 'allowed') {
    return { text: 'Passing on emailed photos saves them to the job, which you\'re not allowed to do by yourself ("Fix and file orders and emails"). Ask an admin to save them to the job first.', isError: true }
  }
  const got = await collectEmailPhotos(ref, ctx, job)
  if (isToolResult(got)) return got
  if (got.failed.length) {
    return { text: `Couldn't get ${got.failed.join(', ')} from "${got.subject}", so the photos aren't attached. Try again, or add them to the job in the app.`, isError: true }
  }
  if (!got.ids.length) return { text: [`"${got.subject}" has no photos to attach.`, logoNote(got.logos)].filter(Boolean).join(' '), isError: true }
  const key = ref.as === 'pdf' || (ref.as !== 'files' && got.ids.length > MAX_AS_FILES) ? 'attach_photos_pdf' : 'attach_photos'
  const before = Array.isArray(rest[key]) ? rest[key] : typeof rest[key] === 'string' ? [rest[key]] : []
  return {
    args: { ...rest, [key]: [...before, ...got.ids] },
    note: [`${plural(got.ids.length)} from "${got.subject}" ${got.ids.length === 1 ? 'is' : 'are'} on ${job.job_number} and attached${key === 'attach_photos_pdf' ? ' as a PDF' : ''}.`, logoNote(got.logos)].filter(Boolean).join(' '),
  }
}

export const saveEmailPhotos: McpTool = {
  name: 'save_email_photos',
  title: 'Save email photos to job',
  description: [
    'Saves the photos attached to an email (e.g. a trade\'s completion photos) to a job\'s Photos tab, so they can then be sent on to the insurer or anyone else.',
    'Give conversation_id (list_mailbox: photos from every incoming email in the conversation), message_id (read_conversation or find_order_emails: that email only) or email_id (list_job_emails).',
    'Photos placed in the email\'s body count too and may not be listed as attachments, so try this even when none are listed.',
    'Saves them all unless photos says which; signature logos and icons are left out, and a photo already saved from an email isn\'t added twice. iPhone HEIC photos become JPEGs. Photos inside a PDF, zip or link aren\'t saved.',
    'If the user has already said which email and which job, go ahead; otherwise confirm them first.',
    'It returns the photos\' numbers on the job: to send them on, use send_email with job_number and attach_photos (a few, as separate files) or attach_photos_pdf (many, as one PDF) with those numbers, after reading the email back. Nothing is sent by this tool. To save and send them on in one go, use send_email\'s attach_email_photos instead.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      job_number: { type: 'string', description: 'The job to put them on, e.g. IRC1001.' },
      conversation_id: { type: 'string', description: 'conversation_id from list_mailbox.' },
      message_id: { type: 'string', description: 'message_id from read_conversation or find_order_emails, for one email only.' },
      email_id: { type: 'string', description: 'email_id from list_job_emails or get_email.' },
      photos: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Only these: attachment file names, or their numbers in the email\'s attachments ("2", "1-4"). Leave out for all of them. A logo left out before is saved if named here.' },
      label: { type: 'string', description: 'A caption for all of them, e.g. "Completed roof repair". Shown under each photo and in the photos PDF. Only if the user gives one.' },
    },
    required: ['job_number'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'orders.manage',

  async run(args, ctx): Promise<McpToolResult> {
    const job = await jobFromArgs(args, ctx)
    if (isToolResult(job)) return job
    const got = await collectEmailPhotos(args, ctx, job)
    if (isToolResult(got)) return got
    const { subject, label, added, already, logos, failed } = got

    const notes = [
      ...(logos.length ? [logoNote(logos)] : []),
      ...(failed.length ? [`Couldn't save: ${failed.join(', ')}. Try again, or add them in the app.`] : []),
      ...(got.fromStoredCopy ? ['Gmail\'s copy wasn\'t found, so these came from the copy saved in the app, which can be missing iPhone HEIC photos.'] : []),
    ]
    if (!added.length && !already.length) {
      return {
        text: [
          failed.length ? `No photos were saved from "${subject}".` : `"${subject}" has no photos to save.`,
          ...notes,
          ...(got.others.length ? [`Its other attachments: ${got.others.join(', ')}.`] : []),
        ].join(' '),
        isError: true,
      }
    }

    const { photos: onJob } = await listJobAttachables(ctx.tenantId, job.id)
    const numbersOf = (ids: string[]) => ids.map(id => onJob.findIndex(p => p.id === id) + 1).filter(n => n > 0)
    const as = (ids: string[]) => `photo${ids.length === 1 ? '' : 's'} ${ranges(numbersOf(ids))}`
    return {
      text: [
        added.length ? `Saved ${plural(added.length)} from "${subject}" to ${job.job_number}, as ${as(added)}${label ? `, labelled "${label}"` : ''}.` : '',
        already.length ? `${added.length ? 'Already there' : `Already on ${job.job_number}`}: ${as(already)}.` : '',
        ...notes,
      ].filter(Boolean).join(' '),
      data: {
        job_number: job.job_number,
        photos: [...added, ...already].map(id => {
          const i = onJob.findIndex(p => p.id === id)
          return { photo_id: id, number: i + 1 || null, filename: onJob[i]?.name ?? null, already_on_job: already.includes(id) }
        }),
        left_out: logos,
        failed,
      },
    }
  },
}
