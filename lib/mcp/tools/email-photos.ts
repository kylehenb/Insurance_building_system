import type { McpTool, McpToolResult } from '@/lib/mcp/server'
import { emailAttachments, type AttachmentSource } from '@/lib/mcp/tools/attachments'
import { isToolResult, jobFromArgs } from '@/lib/mcp/tools/excess'
import { AttachmentReadError } from '@/lib/attachments/read'
import { ImageError } from '@/lib/images/downscale'
import { listJobAttachables } from '@/lib/mail/job-files'
import { resolvePhotoRefs } from '@/lib/mail/job-refs'
import { isPhotoAttachment, looksLikeLogo, prepareEmailPhoto, saveEmailPhoto } from '@/lib/photos/save-email-photos'
import { logError } from '@/lib/health/errors'

// Photos someone emailed in (a trade's completion photos), put on the job's
// Photos tab so they can be sent on with the email tools' attach_photos /
// attach_photos_pdf.

const MAX_LABEL_CHARS = 120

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

export const saveEmailPhotos: McpTool = {
  name: 'save_email_photos',
  title: 'Save email photos to job',
  description: [
    'Saves the photos attached to an email (e.g. a trade\'s completion photos) to a job\'s Photos tab, so they can then be sent on to the insurer or anyone else.',
    'Give conversation_id (list_mailbox: photos from every incoming email in the conversation), message_id (read_conversation or find_order_emails: that email only) or email_id (list_job_emails).',
    'Photos placed in the email\'s body count too and may not be listed as attachments, so try this even when none are listed.',
    'Saves them all unless photos says which; signature logos and icons are left out, and a photo already saved from an email isn\'t added twice. iPhone HEIC photos become JPEGs. Photos inside a PDF, zip or link aren\'t saved.',
    'If the user has already said which email and which job, go ahead; otherwise confirm them first.',
    'It returns the photos\' numbers on the job: to send them on, use send_email with job_number and attach_photos (a few, as separate files) or attach_photos_pdf (many, as one PDF) with those numbers, after reading the email back. Nothing is sent by this tool.',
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

    const added: string[] = []
    const already: string[] = []
    const logos: string[] = []
    const failed = [...unread]
    for (const a of chosen) {
      try {
        const photo = await prepareEmailPhoto({ filename: a.filename, content: await a.load() })
        if (everything && looksLikeLogo(photo)) { logos.push(a.filename); continue }
        const saved = await saveEmailPhoto(ctx.supabase, ctx.tenantId, job.id, photo, label)
        const list = saved.already ? already : added
        if (!added.includes(saved.photoId) && !already.includes(saved.photoId)) list.push(saved.photoId)
      } catch (err) {
        // One bad photo doesn't lose the rest
        if (!(err instanceof ImageError || err instanceof AttachmentReadError)) {
          await logError('save-email-photos', err, { tenantId: ctx.tenantId, jobId: job.id })
        }
        failed.push(a.filename)
      }
    }

    const notes = [
      ...(logos.length ? [`Left out as logos or icons: ${[...new Set(logos)].join(', ')} (name them in photos to save them anyway).`] : []),
      ...(failed.length ? [`Couldn't save: ${failed.join(', ')}. Try again, or add them in the app.`] : []),
      ...(email.fromStoredCopy ? ['Gmail\'s copy wasn\'t found, so these came from the copy saved in the app, which can be missing iPhone HEIC photos.'] : []),
    ]
    if (!added.length && !already.length) {
      const others = attachments.filter(a => !isPhotoAttachment(a)).map(a => a.filename)
      return {
        text: [
          failed.length ? `No photos were saved from "${subject}".` : `"${subject}" has no photos to save.`,
          ...notes,
          ...(others.length ? [`Its other attachments: ${others.join(', ')}.`] : []),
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
