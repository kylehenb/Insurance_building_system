import { describe, it, expect, vi, beforeEach } from 'vitest'
import sharp from 'sharp'
import { fakeSupabase, type Row } from './fake-supabase'

// Photos a trade emailed in, put on the job's Photos tab (save_email_photos):
// real images through the real save, on an in-memory database and storage.

const img = (width: number, height: number, format: 'jpeg' | 'png' | 'tiff', background = '#336699') =>
  sharp({ create: { width, height, channels: 3, background } }).toFormat(format).toBuffer()
const roof = await img(1600, 1200, 'jpeg')
const gutter = await img(320, 240, 'jpeg', '#884422')
const scan = await img(1000, 800, 'tiff')
const logo = await img(300, 300, 'png')
const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(40)])

const att = (filename: string, mimeType: string, data: Buffer | null) => ({ filename, mimeType, data: data ? data.toString('base64') : '', size: data?.length ?? 9 })
const emails: Record<string, { subject: string; attachments: ReturnType<typeof att>[] }> = {}
const list = vi.fn(async () => ({ data: { messages: [{ id: 'gm111111' }] as { id: string }[] } }))
const threadGet = vi.fn(async () => ({ data: { messages: [
  { id: 'gm111111', labelIds: ['INBOX'] }, { id: 'gmsent00', labelIds: ['SENT'] }, { id: 'gm222222', labelIds: ['INBOX'] },
] } }))
vi.mock('@/lib/gmail/client', () => ({ getGmailClient: () => ({ users: { messages: { list }, threads: { get: threadGet } } }) }))
vi.mock('@/lib/gmail/messages', () => ({
  getFullMessage: async (id: string) => { if (!emails[id]) throw Object.assign(new Error('nope'), { code: 404 }); return { id } },
  extractMessageParts: async (m: { id: string }) => emails[m.id],
}))
vi.mock('heic-decode', () => ({ default: async () => ({ width: 800, height: 600, data: new Uint8ClampedArray(800 * 600 * 4).fill(120) }) }))
const logError = vi.fn(async (..._a: unknown[]) => {})
vi.mock('@/lib/health/errors', () => ({ logError: (...a: unknown[]) => logError(...a) }))
vi.mock('@/lib/mcp/tools/excess', () => ({
  isToolResult: (v: unknown) => !!v && typeof v === 'object' && 'text' in v,
  jobFromArgs: async (a: { job_number?: string }) => a.job_number === 'IRC1055' ? { id: 'j1', job_number: 'IRC1055' } : { text: 'No such job.', isError: true },
}))
let db: Record<string, Row[]>
vi.mock('@/lib/mail/job-files', () => ({
  listJobAttachables: async () => ({ files: [], photos: db.photos.map(p => ({ id: p.id, name: p.file_name, label: p.label })) }),
}))

let level = 'allowed'
vi.mock('@/lib/permissions/resolve', () => ({ permissionLevel: async () => level }))

const { saveEmailPhotos, attachEmailPhotos } = await import('../tools/email-photos')

const E1 = '66666666-6666-6666-6666-666666666666'
const files = new Map<string, { bytes: Buffer; type: string }>()
let failUpload = false
const download = vi.fn(async () => ({ data: new Blob([new Uint8Array(roof)]), error: null }))
const ctx = () => ({
  supabase: {
    ...fakeSupabase(db),
    storage: { from: () => ({
      upload: async (path: string, bytes: Buffer, o: { contentType: string }) => {
        if (failUpload) return { error: new Error('storage down') }
        files.set(path, { bytes, type: o.contentType }); return { error: null }
      },
      remove: async () => ({ error: null }), download,
    }) },
  } as never, tenantId: 't1', userId: 'u1',
})
const run = (args: Row) => saveEmailPhotos.run({ job_number: 'IRC1055', ...args }, ctx())

beforeEach(() => {
  vi.clearAllMocks()
  files.clear()
  failUpload = false
  level = 'allowed'
  db = {
    photos: [{ id: 'old', tenant_id: 't1', job_id: 'j1', storage_path: 't1/j1/x.jpg', file_name: 'x.jpg', label: null }],
    communications: [{ id: E1, tenant_id: 't1', type: 'email', subject: 'Roof done', gmail_message_id: '<a@b>', attachments: [{ filename: 'roof.jpg', storage_path: 'p/roof.jpg', mime_type: 'image/jpeg', size_bytes: 5 }] }],
  }
  emails.gm111111 = { subject: 'Roof done', attachments: [
    att('roof.jpg', 'image/jpeg', roof), att('Invoice.pdf', 'application/pdf', Buffer.from('%PDF')),
    att('IMG_2.HEIC', 'application/octet-stream', heic), att('image001.png', 'image/png', logo),
  ] }
  emails.gm222222 = { subject: 'Re: Roof done', attachments: [att('roof again.jpg', 'image/jpeg', roof), att('gutter.jpg', 'image/jpeg', gutter)] }
})

describe('save_email_photos', () => {
  it('puts an email\'s photos on the job, HEIC as JPEG, without the logo, and gives their numbers', async () => {
    const res = await run({ message_id: 'gm111111', label: 'Completed roof' })
    expect(res.text).toBe('Saved 2 photos from "Roof done" to IRC1055, as photos 2-3, labelled "Completed roof". Left out as logos or icons: image001.png (name them in photos to save them anyway).')
    expect(db.photos.slice(1)).toEqual([
      expect.objectContaining({ tenant_id: 't1', job_id: 'j1', file_name: 'roof.jpg', label: 'Completed roof', mime_type: 'image/jpeg', size_bytes: roof.length }),
      expect.objectContaining({ file_name: 'IMG_2.jpg', mime_type: 'image/jpeg' }),
    ])
    const [first, second] = db.photos.slice(1).map(p => files.get(p.storage_path as string)!)
    expect(first.bytes.equals(roof)).toBe(true)
    expect((await sharp(second.bytes).metadata())).toMatchObject({ format: 'jpeg', width: 800, height: 600 })
    expect(res.data?.photos).toEqual([expect.objectContaining({ number: 2, already_on_job: false }), expect.objectContaining({ number: 3 })])
  })

  it('takes a whole conversation\'s incoming emails, each photo once', async () => {
    const res = await run({ conversation_id: 'th123456' })
    expect(db.photos.slice(1).map(p => p.file_name)).toEqual(['roof.jpg', 'IMG_2.jpg', 'gutter.jpg'])
    expect(res.text).toMatch(/^Saved 3 photos .* as photos 2-4\./)
  })

  it('doesn\'t add them again', async () => {
    await run({ message_id: 'gm111111' })
    const res = await run({ message_id: 'gm111111' })
    expect(res.isError).toBeUndefined()
    expect(res.text).toMatch(/^Already on IRC1055: photos 2-3\./)
    expect(db.photos).toHaveLength(3)
  })

  it('saves only the ones named, even a logo, and nothing when one doesn\'t match', async () => {
    expect((await run({ message_id: 'gm111111', photos: ['1', 'fence'] })).text).toMatch(/^Not in "Roof done": fence\. Nothing saved\. The attachments are: 1\. roof\.jpg; 2\. Invoice\.pdf/)
    expect((await run({ message_id: 'gm111111', photos: ['Invoice'] })).text).toMatch(/^Not a photo: Invoice\.pdf/)
    expect(db.photos).toHaveLength(1)
    await run({ message_id: 'gm111111', photos: ['1', 'image001'] })
    expect(db.photos.slice(1).map(p => p.file_name)).toEqual(['roof.jpg', 'image001.png'])
  })

  it('reads a saved email from Gmail, and says so when only the stored copy is left', async () => {
    expect((await run({ email_id: E1 })).text).toMatch(/^Saved 2 photos/)
    expect(download).not.toHaveBeenCalled()
    db.photos.length = 1
    list.mockResolvedValueOnce({ data: { messages: [] } })
    expect((await run({ email_id: E1 })).text).toMatch(/^Saved 1 photo .*as photo 2\..*missing iPhone HEIC/)
  })

  it('converts other types, and one bad photo doesn\'t lose the rest', async () => {
    emails.gm111111.attachments = [att('scan.tiff', 'image/tiff', scan), att('broken.jpg', 'image/jpeg', Buffer.alloc(30_000, 1)), att('image002.emz', 'image/x-emz', Buffer.from('tiny')), att('big.jpg', 'image/jpeg', null)]
    const res = await run({ message_id: 'gm111111' })
    expect(db.photos.slice(1).map(p => p.file_name)).toEqual(['scan.jpg'])
    expect(res.text).toMatch(/Left out as logos or icons: image002\.emz /)
    expect(res.text).toMatch(/Couldn't save: big\.jpg, broken\.jpg/)
  })

  it('says so when nothing was saved', async () => {
    emails.gm111111.attachments = [att('Invoice.pdf', 'application/pdf', Buffer.from('%PDF'))]
    expect(await run({ message_id: 'gm111111' })).toMatchObject({ isError: true, text: '"Roof done" has no photos to save. Its other attachments: Invoice.pdf.' })
    expect(await run({ message_id: 'gmgone00' })).toMatchObject({ isError: true })
    expect(await run({})).toMatchObject({ isError: true })
    failUpload = true
    expect((await run({ message_id: 'gm222222' })).text).toMatch(/^No photos were saved .*Couldn't save: roof again\.jpg, gutter\.jpg/)
    expect(logError).toHaveBeenCalled()
    expect(db.photos).toHaveLength(1)
  })
})

describe('attach_email_photos', () => {
  const JOB = { id: 'j1', job_number: 'IRC1055' }
  const attach = (ref: Row, rest: Row = {}) => attachEmailPhotos({ to: 'claims@insurer.com', ...rest, attach_email_photos: ref }, ctx(), JOB)

  it('saves the photos and names exactly those in the email, keeping what it already attached', async () => {
    const out = await attach({ conversation_id: 'th123456' }, { attach_photos: ['1'] })
    const ids = db.photos.slice(1).map(p => p.id)
    expect(ids).toHaveLength(3)
    expect(out).toEqual({
      args: { to: 'claims@insurer.com', attach_photos: ['1', ...ids] },
      note: '3 photos from "Roof done" are on IRC1055 and attached. Left out as logos or icons: image001.png (name them in photos to save them anyway).',
    })
  })

  it('uses photos already saved, so trying again is safe', async () => {
    await run({ message_id: 'gm111111' })
    const ids = db.photos.slice(1).map(p => p.id)
    expect(await attach({ message_id: 'gm111111' })).toMatchObject({ args: { attach_photos: ids } })
    expect(db.photos).toHaveLength(3)
  })

  it('makes one PDF of them when asked, or when there are many', async () => {
    expect(await attach({ message_id: 'gm111111', as: 'pdf' })).toMatchObject({ args: { attach_photos_pdf: [expect.any(String), expect.any(String)] } })
    emails.gm111111.attachments = await Promise.all(Array.from({ length: 11 }, async (_, i) => att(`p${i}.jpg`, 'image/jpeg', await img(400 + i, 300, 'jpeg'))))
    const many = await attach({ message_id: 'gm111111' }) as { args: Row }
    expect(many.args.attach_photos_pdf).toHaveLength(11)
    expect(many.args.attach_photos).toBeUndefined()
  })

  it('is an error when a photo can\'t be had, there are none, or the user may not save them', async () => {
    emails.gm222222.attachments.push(att('big.jpg', 'image/jpeg', null))
    expect(await attach({ message_id: 'gm222222' })).toMatchObject({ isError: true, text: expect.stringMatching(/^Couldn't get big\.jpg/) })
    emails.gm222222.attachments = [att('image001.png', 'image/png', logo)]
    expect(await attach({ message_id: 'gm222222' })).toMatchObject({ isError: true, text: expect.stringMatching(/has no photos to attach\. Left out/) })
    level = 'approval'
    db.photos.length = 1
    expect(await attach({ message_id: 'gm111111' })).toMatchObject({ isError: true })
    expect(db.photos).toHaveLength(1)
  })
})
