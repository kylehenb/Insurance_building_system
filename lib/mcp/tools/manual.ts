import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { INSURER_PREFIX, listPages, pageHistory, pagesFor, PEOPLE_PREFIX, slug, type ManualPage } from '@/lib/manual/pages'

// The office manual by voice and chat (tech spec §27): the pages IRC writes
// and keeps up to date about how the office works. Reading it needs "Read the
// office manual" (manual.view — admins by default). Nobody edits it by hand:
// to change something, the owner just says so ("remember…", or a comment on
// a card) and IRC works it in.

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
    'Nobody edits it by hand: if the owner says something in it is wrong or has changed, pass that on with remember, and IRC works it in.',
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
