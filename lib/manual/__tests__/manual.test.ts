import { describe, it, expect, vi, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from '@/lib/mcp/__tests__/fake-supabase'

// The office manual (tech spec §27): pages IRC writes and keeps up to date by
// itself, each change kept as a version; the AI reads only the pages that
// apply, and what's been taught since they were written.

const tables: Record<string, Row[]> = {}
const db = fakeSupabase(tables) as never

const { isManualPath, slug, stagePageFor, pagesFor, savePage, listPages, pageHistory, formatManual } = await import('../pages')
const { manualLearning, unmergedLessons, MANUAL_MARK } = await import('../read')
const { writeManual, parsePages } = await import('../writer')
const { parseManualText } = await import('@/components/manual/ManualText')
type ManualPage = import('../pages').ManualPage

beforeEach(() => {
  for (const k of Object.keys(tables)) delete tables[k]
  vi.spyOn(console, 'error').mockImplementation(() => {})
  tables.manual_pages = []
  tables.manual_page_versions = []
  tables.learning_lessons = []
  tables.learning_reviews = []
})

const page = (path: string, title: string, keys: string[] = [], body = `About ${title}`): ManualPage =>
  ({ id: path, path, title, body, keys, version: 1, updated_by: 'seed', updated_at: '2026-12-01T00:00:00Z' })

describe('pages', () => {
  it('knows its own paths', () => {
    expect(isManualPath('stages/5-signature')).toBe(true)
    expect(isManualPath('standards')).toBe(true)
    expect(isManualPath('people/brush-bros')).toBe(true)
    expect(isManualPath('insurers/suncorp')).toBe(true)
    expect(isManualPath('stages/99-made-up')).toBe(false)
    expect(isManualPath('people/Bad Name')).toBe(false)
    expect(isManualPath('../etc')).toBe(false)
    expect(slug('Brush Bros Painting!')).toBe('brush-bros-painting')
  })

  it('picks the stage page from the job\'s phase (no job: new orders)', () => {
    expect(stagePageFor('awaiting_signature')).toBe('stages/5-signature')
    expect(stagePageFor('in_repair')).toBe('stages/6-repairs')
    expect(stagePageFor(null)).toBe('stages/1-new-order')
  })

  const all = [
    page('stages/1-new-order', 'New orders'), page('stages/5-signature', 'Quote approved'), page('stages/6-repairs', 'Repairs'),
    page('standards', 'Standards'), page('writing', 'How the office writes'),
    page('insurers/suncorp', 'Suncorp', ['suncorp', 'suncorp.com.au']), page('insurers/allianz', 'Allianz', ['allianz']),
    page('people/brush-bros', 'Dave at Brush Bros', ['dave', 'brush bros', 'brushbros.com.au', 'dave@brushbros.com.au']),
    page('people/sam-plumbing', 'Sam\'s Plumbing', ['sam', 'samsplumbing.com.au']),
  ]

  it('gives the stage page, the office pages, and the pages about the insurer and people involved', () => {
    const got = pagesFor(all, { phase: 'awaiting_signature', insurer: 'Suncorp', people: ['Dave Smith', 'dave@brushbros.com.au'] }).map(p => p.path)
    expect(got).toEqual(['stages/5-signature', 'standards', 'writing', 'insurers/suncorp', 'people/brush-bros'])
  })

  it('adds the next stage for a plan, and no stage page when the phase is unknown', () => {
    expect(pagesFor(all, { phase: 'awaiting_signature', withNext: true }).map(p => p.path)).toEqual(['stages/5-signature', 'stages/6-repairs', 'standards', 'writing'])
    expect(pagesFor(all, {}).map(p => p.path)).toEqual(['standards', 'writing'])
  })

  it('finds a person\'s page from an email domain alone', () => {
    expect(pagesFor(all, { people: ['accounts@samsplumbing.com.au'] }).map(p => p.path)).toContain('people/sam-plumbing')
  })

  it('saves each change as a version, and nothing when the text is the same', async () => {
    expect(await savePage(db, 't1', { path: 'standards', title: 'Standards', body: 'Same day.', updatedBy: 'seed', reason: 'First draft' })).toBe(true)
    expect(await savePage(db, 't1', { path: 'standards', title: 'Standards', body: 'Same day.', updatedBy: 'nightly', reason: 'No change' })).toBe(false)
    expect(await savePage(db, 't1', { path: 'standards', title: 'Standards', body: 'Same day, always.', updatedBy: 'nightly', reason: 'Owner said always' })).toBe(true)
    const [p] = await listPages(db, 't1')
    expect(p).toMatchObject({ path: 'standards', body: 'Same day, always.', version: 2, updated_by: 'nightly' })
    const history = await pageHistory(db, 't1', { path: 'standards' })
    expect(history.map(v => [v.version, v.reason])).toEqual(expect.arrayContaining([[1, 'First draft'], [2, 'Owner said always']]))
    await expect(savePage(db, 't1', { path: 'secret/page', title: 'x', body: 'x', updatedBy: 'seed', reason: '' })).rejects.toThrow()
  })

  it('reads as one block the AI follows', () => {
    const text = formatManual([page('standards', 'Standards', [], 'Send for signature the same day.')])
    expect(text).toContain('THE OFFICE MANUAL')
    expect(text).toContain('## Standards (standards)\nSend for signature the same day.')
    expect(formatManual([])).toBe('')
  })
})

describe('reading it with what was taught since', () => {
  it('is null with no manual, so the lessons are read as before', async () => {
    expect(await manualLearning(db, 't1', { phase: 'in_repair' })).toBeNull()
  })

  it('gives the pages that apply and only the lessons newer than the last merge', async () => {
    await savePage(db, 't1', { path: 'stages/6-repairs', title: 'Repairs', body: 'Book trades in order.', updatedBy: 'seed', reason: 'x' })
    await savePage(db, 't1', { path: 'stages/5-signature', title: 'Signature', body: 'Send it.', updatedBy: 'seed', reason: 'x' })
    tables.learning_reviews.push({ tenant_id: 't1', feature: MANUAL_MARK, reviewed_to: '2026-12-05T00:00:00Z' })
    tables.learning_lessons.push(
      { id: 'old', tenant_id: 't1', feature: 'office', status: 'active', applies_when: 'Always', lesson: 'Merged already', support_count: 2, contradict_count: 0, updated_at: '2026-12-01T00:00:00Z' },
      { id: 'new', tenant_id: 't1', feature: 'office', status: 'active', applies_when: 'Emails to Dave', lesson: 'Keep it casual', support_count: 1, contradict_count: 0, updated_at: '2026-12-08T00:00:00Z' },
      { id: 'other', tenant_id: 't1', feature: 'report', status: 'active', applies_when: 'Reports', lesson: 'Not the manual\'s', support_count: 3, contradict_count: 0, updated_at: '2026-12-08T00:00:00Z' },
    )
    const text = (await manualLearning(db, 't1', { phase: 'in_repair' }))!
    expect(text).toContain('Book trades in order.')
    expect(text).not.toContain('Send it.')
    expect(text).toContain('TAUGHT OR LEARNED SINCE THE MANUAL WAS LAST WRITTEN')
    expect(text).toContain('Keep it casual')
    expect(text).not.toContain('Merged already')
    expect(text).not.toContain('Not the manual\'s')
    expect((await unmergedLessons(db, 't1', null)).map(l => l.id).sort()).toEqual(['new', 'old'])
  })
})

/** A stand-in for the Anthropic client: each call answers with the next set of pages */
function writerClient(answers: { pages: Row[] }[]) {
  const calls: { system: string; content: string }[] = []
  const client = {
    beta: {
      messages: {
        stream: (params: { system: string; messages: { content: string }[] }) => {
          calls.push({ system: params.system, content: params.messages[0].content })
          const answer = answers[Math.min(calls.length - 1, answers.length - 1)]
          return {
            finalMessage: async () => ({
              model: 'claude-test', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 20 },
              content: [{ type: 'text', text: JSON.stringify(answer) }],
            }),
          }
        },
      },
    },
  }
  return { client: client as never, calls }
}

describe('the writer', () => {
  it('keeps only the manual\'s own pages from the model', () => {
    const pages = parsePages(JSON.stringify({ pages: [
      { path: 'stages/5-signature', title: 'Signature', keys: [], body: 'Send it.', reason: 'x' },
      { path: 'stages/5-signature', title: 'Again', keys: [], body: 'Dupe', reason: 'x' },
      { path: 'random/thing', title: 'No', keys: [], body: 'No', reason: 'x' },
      { path: 'standards', title: 'Empty', keys: [], body: '  ', reason: 'x' },
    ] }))
    expect(pages.map(p => p.path)).toEqual(['stages/5-signature'])
    expect(() => parsePages('not json')).toThrow()
  })

  it('writes the first draft from 3 months of work in two parts, leaving Midcity out', async () => {
    const now = new Date('2026-12-10T00:00:00Z')
    tables.jobs = [
      { id: 'j1', tenant_id: 't1', job_number: 'IRC1068', insurer: 'Suncorp', phase: 'in_repair', created_at: '2026-10-01T00:00:00Z' },
      { id: 'm1', tenant_id: 't1', job_number: 'MC1', insurer: 'Midcity', phase: 'assessment', created_at: '2026-10-01T00:00:00Z' },
    ]
    tables.activity_log = [
      { tenant_id: 't1', created_at: '2026-11-20T00:00:00Z', action: 'send.signing', event: 'send_for_signature', summary: 'Sent the contract for signature', via: 'app', outcome: 'done', job_id: 'j1' },
      { tenant_id: 't1', created_at: '2026-11-21T00:00:00Z', action: 'jobs.edit', event: null, summary: 'Midcity report edited', via: 'app', outcome: 'done', job_id: 'm1' },
    ]
    tables.communications = [
      { tenant_id: 't1', type: 'email', direction: 'outbound', created_at: '2026-11-22T00:00:00Z', contact_name: 'Dave', to_email: 'dave@brushbros.com.au', subject: 'Painting Tuesday', body_text: 'Hi Dave, Tuesday works. Cheers', job_id: 'j1' },
      { tenant_id: 't1', type: 'email', direction: 'outbound', created_at: '2026-11-23T00:00:00Z', contact_name: 'Midcity', to_email: 'x@midcity.com', subject: 'Midcity secret', body_text: 'Not ours', job_id: 'm1' },
    ]
    tables.learning_lessons = [{ id: 'l1', tenant_id: 't1', feature: 'office', status: 'active', source: 'taught', applies_when: 'Emails to Dave', lesson: 'Keep it casual', support_count: 1, contradict_count: 0, updated_at: '2026-12-01T00:00:00Z' }]
    const { client, calls } = writerClient([
      { pages: [
        { path: 'stages/5-signature', title: 'Signature', keys: [], body: 'Send for signature the day it\'s approved.', reason: 'First draft' },
        { path: 'standards', title: 'Standards', keys: [], body: 'Same day.', reason: 'First draft' },
        { path: 'people/brush-bros', title: 'Should be dropped from this part', keys: [], body: 'x', reason: 'x' },
      ] },
      { pages: [{ path: 'people/brush-bros', title: 'Dave at Brush Bros', keys: ['dave', 'brushbros.com.au'], body: 'Painter. Keep it casual.', reason: 'First draft' }] },
    ])
    const result = await writeManual(db, { tenantId: 't1', client, now })
    expect(result.mode).toBe('seed')
    expect(result.changed.sort()).toEqual(['people/brush-bros', 'stages/5-signature', 'standards'])
    expect(calls).toHaveLength(2)
    for (const c of calls) {
      expect(c.content).toContain('Sent the contract for signature')
      expect(c.content).toContain('Hi Dave, Tuesday works')
      expect(c.content).toContain('Keep it casual')
      expect(c.content).not.toContain('Midcity secret')
      expect(c.content).not.toContain('Midcity report edited')
    }
    const people = (await listPages(db, 't1')).find(p => p.path === 'people/brush-bros')!
    expect(people).toMatchObject({ title: 'Dave at Brush Bros', updated_by: 'seed', keys: ['dave', 'brushbros.com.au'] })
    expect(tables.learning_reviews[0]).toMatchObject({ feature: MANUAL_MARK, tenant_id: 't1', reviewed_to: '2026-12-01T00:00:00Z' })
  })

  it('merges only what changed since, and makes no call when nothing did', async () => {
    await savePage(db, 't1', { path: 'stages/5-signature', title: 'Signature', body: 'Send for signature.', updatedBy: 'seed', reason: 'x' })
    tables.learning_reviews.push({ tenant_id: 't1', feature: MANUAL_MARK, reviewed_to: '2026-12-05T00:00:00Z' })
    tables.learning_lessons = [{ id: 'old', tenant_id: 't1', feature: 'action_card', status: 'active', source: 'learned', applies_when: 'x', lesson: 'Already in', support_count: 2, contradict_count: 0, updated_at: '2026-12-01T00:00:00Z' }]
    const quiet = writerClient([{ pages: [] }])
    expect(await writeManual(db, { tenantId: 't1', client: quiet.client })).toMatchObject({ mode: 'skipped' })
    expect(quiet.calls).toHaveLength(0)

    tables.learning_lessons.push(
      { id: 'new', tenant_id: 't1', feature: 'office', status: 'active', source: 'taught', applies_when: 'Approved quotes', lesson: 'Send for signature the same day', support_count: 1, contradict_count: 0, updated_at: '2026-12-08T00:00:00Z' },
      { id: 'gone', tenant_id: 't1', feature: 'action_card', status: 'retired', source: 'learned', applies_when: 'y', lesson: 'Wait two days', retired_reason: 'Contradicted', support_count: 0, contradict_count: 3, updated_at: '2026-12-07T00:00:00Z' },
    )
    const { client, calls } = writerClient([{ pages: [{ path: 'stages/5-signature', title: 'Signature', keys: [], body: 'Send for signature the same day it\'s approved.', reason: 'Owner said same day' }] }])
    const result = await writeManual(db, { tenantId: 't1', client })
    expect(result).toMatchObject({ mode: 'update', changed: ['stages/5-signature'] })
    expect(calls).toHaveLength(1)
    expect(calls[0].content).toContain('CURRENT PAGES')
    expect(calls[0].content).toContain('Send for signature the same day')
    expect(calls[0].content).toContain('Wait two days')
    expect(calls[0].content).not.toContain('Already in')
    expect((await listPages(db, 't1'))[0]).toMatchObject({ version: 2, updated_by: 'nightly' })
    expect(tables.learning_reviews.find(r => r.feature === MANUAL_MARK)!.reviewed_to).toBe('2026-12-08T00:00:00Z')
  })
})

describe('the page text', () => {
  it('shows headings, numbered steps, bullets and paragraphs', () => {
    const blocks = parseManualText('## Steps\n1. Send it\n2. Check the excess\n\nExceptions:\n- **Allianz**: copy the assessor\n- Suncorp: attach photos')
    expect(blocks.map(b => b.kind)).toEqual(['heading', 'list', 'para', 'list'])
    expect(blocks[1]).toMatchObject({ ordered: true, items: [{ text: 'Send it' }, { text: 'Check the excess' }] })
    expect(blocks[3]).toMatchObject({ ordered: false })
  })
})

describe('action cards and job plans', () => {
  it('read the manual\'s pages for the card when there is a manual, and the lessons when there isn\'t', async () => {
    const { cardLearning } = await import('@/lib/actions/learning')
    tables.learning_events = []
    tables.learning_lessons = [{ id: 'l', tenant_id: 't1', feature: 'action_card', status: 'active', applies_when: 'Approved quotes', lesson: 'Send for signature', support_count: 3, contradict_count: 0, updated_at: '2026-11-01T00:00:00Z' }]
    const situation = { kind: 'email', on_job: 'yes', phase: 'awaiting_signature', insurer: 'Suncorp', sender_email: 'claims@suncorp.com.au', sender_name: null, sender_domain: 'suncorp.com.au', subject: 'Approved' }

    const before = await cardLearning(db, 't1', situation, 'card-1')
    expect(before).toContain('LESSONS FROM THE OFFICE\'S PAST DECISIONS')
    expect(before).not.toContain('THE OFFICE MANUAL')

    await savePage(db, 't1', { path: 'stages/5-signature', title: 'Signature', body: 'Send it the same day.', updatedBy: 'seed', reason: 'x' })
    await savePage(db, 't1', { path: 'stages/6-repairs', title: 'Repairs', body: 'Book trades in order.', updatedBy: 'seed', reason: 'x' })
    await savePage(db, 't1', { path: 'insurers/suncorp', title: 'Suncorp', body: 'Attach photos.', keys: ['suncorp', 'suncorp.com.au'], updatedBy: 'seed', reason: 'x' })
    tables.learning_reviews.push({ tenant_id: 't1', feature: MANUAL_MARK, reviewed_to: '2026-12-01T00:00:00Z' })

    const card = await cardLearning(db, 't1', situation, 'card-1')
    expect(card).toContain('Send it the same day.')
    expect(card).toContain('Attach photos.')
    expect(card).not.toContain('Book trades in order.')
    // The lesson is in the manual now: not read twice
    expect(card).not.toContain('LESSONS FROM')

    const plan = await cardLearning(db, 't1', situation, '', { withNext: true })
    expect(plan).toContain('Book trades in order.')

    // A card made before phases were kept: no stage page rather than the wrong one
    const old = Object.fromEntries(Object.entries(situation).filter(([k]) => k !== 'phase'))
    expect(await cardLearning(db, 't1', old, 'card-2')).not.toContain('Send it the same day.')
  })
})
