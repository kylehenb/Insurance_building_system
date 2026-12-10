import { describe, it, expect, beforeEach } from 'vitest'
import { fakeSupabase, type Row } from './fake-supabase'

// The office manual by voice and chat (tech spec §27): read_manual lists the
// pages and reads one from what's said; get_office_memory reads the pages
// about how the office writes and who it's to, and what was taught since.

const tables: Record<string, Row[]> = {}
const { readManual } = await import('@/lib/mcp/tools/manual')
const { getOfficeMemory } = await import('@/lib/mcp/tools/memory')
const { savePage } = await import('@/lib/manual/pages')
const { MANUAL_MARK } = await import('@/lib/manual/read')

const db = () => fakeSupabase(tables) as never
const ctx = () => ({ supabase: db(), tenantId: 't1', userId: 'u1' }) as never

beforeEach(async () => {
  for (const k of Object.keys(tables)) delete tables[k]
  tables.manual_pages = []
  tables.manual_page_versions = []
  tables.learning_lessons = []
  tables.learning_reviews = []
})

async function seed() {
  const save = (path: string, title: string, body: string, keys: string[] = []) => savePage(db(), 't1', { path, title, body, keys, updatedBy: 'seed', reason: 'First draft' })
  await save('stages/5-signature', 'Quote approved: signature and excess', 'Send for signature the same day.')
  await save('standards', 'Standards', 'As soon as possible unless the insurer says otherwise.')
  await save('writing', 'How the office writes', 'Short and plain. Sign off as the office.')
  await save('people/brush-bros', 'Dave at Brush Bros', 'Painter. Keep it casual.', ['dave', 'brush bros', 'brushbros.com.au'])
  await save('insurers/suncorp', 'Suncorp', 'Attach photos to every report.', ['suncorp'])
}

describe('read_manual', () => {
  it('says when there is no manual yet', async () => {
    const out = await readManual.run({}, ctx())
    expect(out.text).toContain('hasn\'t written the office manual yet')
  })

  it('lists the pages and what changed lately', async () => {
    await seed()
    const out = await readManual.run({}, ctx())
    expect(out.text).toContain('The office manual has 5 pages: Quote approved: signature and excess, Standards, How the office writes, Suncorp, Dave at Brush Bros.')
    expect(out.text).toContain('First draft')
  })

  it('reads a page from a stage, a person or an insurer', async () => {
    await seed()
    expect((await readManual.run({ page: 'signature' }, ctx())).text).toContain('Send for signature the same day.')
    expect((await readManual.run({ page: 'Dave' }, ctx())).text).toContain('Keep it casual.')
    expect((await readManual.run({ page: 'the Suncorp page' }, ctx())).text).toContain('Attach photos')
    expect((await readManual.run({ page: 'standards' }, ctx())).text).toContain('As soon as possible')
    const none = await readManual.run({ page: 'pool cleaning' }, ctx())
    expect(none.isError).toBe(true)
    expect(none.text).toContain('The pages are:')
  })

  it('needs "Read the office manual"', () => {
    expect(readManual.permission).toBe('manual.view')
  })
})

describe('get_office_memory with a manual', () => {
  it('reads how the office writes, its standards and the page about who it\'s to — not stage pages — plus what was taught since', async () => {
    await seed()
    tables.learning_reviews.push({ tenant_id: 't1', feature: MANUAL_MARK, reviewed_to: '2026-12-05T00:00:00Z' })
    tables.learning_lessons.push(
      { id: 'n', tenant_id: 't1', feature: 'office', status: 'active', applies_when: 'Emails to Dave', lesson: 'No exclamation marks.', support_count: 1, contradict_count: 0, updated_at: '2026-12-08T00:00:00Z' },
      { id: 'o', tenant_id: 't1', feature: 'office', status: 'active', applies_when: 'Emails to Raj', lesson: 'Formal.', support_count: 1, contradict_count: 0, updated_at: '2026-12-08T00:00:00Z' },
    )
    const out = await getOfficeMemory.run({ about: 'dave@brushbros.com.au' }, ctx())
    expect(out.text).toContain('Short and plain.')
    expect(out.text).toContain('As soon as possible')
    expect(out.text).toContain('Keep it casual.')
    expect(out.text).not.toContain('Send for signature')
    expect(out.text).not.toContain('Attach photos')
    expect(out.text).toContain('No exclamation marks.')
    expect(out.text).not.toContain('Formal.')
  })
})
