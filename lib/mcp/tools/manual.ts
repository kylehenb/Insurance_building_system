import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { INSURER_PREFIX, listPages, pageHistory, pagesFor, PEOPLE_PREFIX, slug, type ManualPage } from '@/lib/manual/pages'
import { writeManual } from '@/lib/manual/writer'
import { debrief, MAX_SAID, OFFICE, spokenTakeaways } from '@/lib/learning/debrief'
import { later } from '@/lib/background'

// The office manual by voice and chat (tech spec §27): the pages IRC writes
// and keeps up to date about how the office works. Reading it needs "Read the
// office manual" (manual.view — admins by default). Nobody edits it by hand:
// to change something, the owner says so (update_manual with the change, or
// anything passed on) and IRC works it in.

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const db = (ctx: McpContext) => ctx.supabase as unknown as SupabaseClient

const when = (iso: string) => new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'Australia/Perth' })

/** A page from what's said: its path, its title, or a name on it ("the signature page", "Dave", "Suncorp") */
function findPage(pages: ManualPage[], said: string): ManualPage | null {
  const s = said.toLowerCase().replace(/\b(the|page|section|stage)\b/g, ' ').replace(/\s+/g, ' ').trim()
  if (!s) return null
  const exact = pages.find(p => p.path === s || p.title.toLowerCase() === s || p.path.split('/')[1] === slug(s))
  if (exact) return exact
  const named = pagesFor(pages, { people: [s], insurer: s }).filter(p => p.path.startsWith(PEOPLE_PREFIX) || p.path.startsWith(INSURER_PREFIX))
  if (named.length) return named[0]
  const words = s.split(' ').filter(w => w.length > 3)
  return pages.find(p => words.some(w => p.title.toLowerCase().includes(w) || p.path.includes(w))) ?? null
}

export const readManual: McpTool = {
  name: 'read_manual',
  title: 'Read the office manual',
  description: [
    'The office manual: plain-English pages IRC writes and keeps up to date about how this office works — a page for each stage of a job (new orders, booking and attending, report and quote, waiting on the insurer, signature and excess, repairs, invoicing, closing), the office\'s standards and how it writes, and pages about insurers and people.',
    'With no page, lists the pages and what changed lately. page: a page\'s name, a stage, a person, a company or an insurer ("signature", "Suncorp", "Dave") — reads that page in full.',
    'Nobody edits it by hand: if the owner says something in it is wrong or has changed, use update_manual with the change, and IRC rewrites the page.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { page: { type: 'string', description: 'A page\'s name, a stage, or a person, company or insurer, e.g. "repairs", "standards", "Suncorp", "Brush Bros".' } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'manual.view',

  async run(args, ctx): Promise<McpToolResult> {
    const pages = await listPages(db(ctx), ctx.tenantId)
    if (!pages.length) return { text: 'IRC hasn\'t written the office manual yet. The first draft is written overnight from the last 3 months of jobs and emails.', data: { pages: [] } }
    const said = str(args.page)
    if (said) {
      const page = findPage(pages, said)
      if (!page) return { text: `There's no page about "${said}" in the office manual. The pages are: ${pages.map(p => p.title).join(', ')}.`, isError: true }
      return {
        text: `${page.title} (last updated ${when(page.updated_at)})\n\n${page.body}`,
        data: { path: page.path, title: page.title, version: page.version, updated_at: page.updated_at },
      }
    }
    const recent = await pageHistory(db(ctx), ctx.tenantId, { limit: 5 }).catch(() => [])
    return {
      text: [
        `The office manual has ${pages.length} pages: ${pages.map(p => p.title).join(', ')}.`,
        recent.length ? `Lately: ${recent.map(v => `${v.title} (${when(v.created_at)}) — ${v.reason ?? 'updated'}`).join('; ')}.` : '',
      ].filter(Boolean).join('\n'),
      data: { pages: pages.map(p => ({ path: p.path, title: p.title, updated_at: p.updated_at })), recent: recent.map(v => ({ path: v.path, title: v.title, reason: v.reason, at: v.created_at })) },
    }
  },
}

export const updateManual: McpTool = {
  name: 'update_manual',
  title: 'Update the office manual',
  description: [
    'Changes or rewrites the office manual now. With change: what the owner says a page should say instead, in their words ("the repairs page is wrong — we book the plasterer before the painter", "add to Suncorp: always copy the assessor in"); IRC takes it as the owner\'s instruction and rewrites the page(s) straight away. Without change: brings the whole manual up to date now with everything taught since it was last written (or writes the first draft if there isn\'t one).',
    'page: which page, if the owner said ("repairs", "Suncorp", "standards"). Read back what IRC took from it. Rewriting takes a minute or two (the first draft a few minutes); read_manual shows the result.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      change: { type: 'string', description: 'What the page should say instead, in the owner\'s words, in full.' },
      page: { type: 'string', description: 'The page it\'s about, if said: a stage, "standards", "writing", a person, company or insurer.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // The same as the settings page's Write it now / Update now
  permission: 'settings.edit',

  async run(args, ctx): Promise<McpToolResult> {
    const pages = await listPages(db(ctx), ctx.tenantId)
    const change = str(args.change).slice(0, MAX_SAID)
    const said = str(args.page)
    const page = said ? findPage(pages, said) : null
    const rewrite = () => later('manual-write', () => writeManual(db(ctx), { tenantId: ctx.tenantId, by: 'owner' }), { tenantId: ctx.tenantId })
    if (!change) {
      rewrite()
      return {
        text: pages.length
          ? 'Bringing the office manual up to date now with everything taught since it was last written — a minute or two. If nothing new was taught, nothing changes.'
          : 'Writing the office manual\'s first draft now from the last 3 months of jobs and emails — it takes a few minutes. Ask me to read the manual after.',
        data: { started: true, first_draft: !pages.length },
      }
    }
    const points = await debrief(db(ctx), {
      tenantId: ctx.tenantId, userId: ctx.userId, feature: OFFICE, said: change,
      situation: { kind: 'manual', page: page?.path ?? (said || null) },
      situationText: page ? `The office manual's "${page.title}" page` : said ? `The office manual, about ${said}` : 'The office manual',
      happened: `The owner changed the office manual ${ctx.via === 'chat' ? 'in the app\'s chat' : 'by voice'}${page ? `:\n${page.title}\n${page.body.slice(0, 3000)}` : '.'}`,
      recordEvent: { kind: 'manual' },
    })
    if (!points.length) return { text: 'I didn\'t take a change from that — say what the page should say from now on.', data: { takeaways: [] }, isError: true }
    rewrite()
    return {
      text: `${spokenTakeaways(points)}\n${pages.length ? `Rewriting ${page ? `the ${page.title} page` : 'the pages it touches'} now — a minute or two.` : 'There\'s no manual yet, so the first draft is being written now with this in it — a few minutes.'}`,
      data: { takeaways: points, page: page?.path ?? null, started: true },
    }
  },
}
