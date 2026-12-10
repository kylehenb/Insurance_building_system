import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { debrief, MAX_SAID, OFFICE, officeMemory, spokenTakeaways } from '@/lib/learning/debrief'
import { formatManual, listPages, OFFICE_PAGES, pagesFor } from '@/lib/manual/pages'
import { manualMark, unmergedLessons } from '@/lib/manual/read'

// The office memory by voice and chat (tech spec §24.8): "remember, Dave at
// Brush Bros likes it casual" teaches IRC anywhere, not just on a card; and
// before writing anything in the office's voice, Claude reads what it's been
// taught about that person and how the office writes. Once the office manual
// is written (tech spec §27), that's its writing and standards pages, the
// pages about who it's to, and what's been taught since they were written.

const EMAIL_NOISE = new Set(['com', 'net', 'org', 'gov', 'edu', 'www', 'mail', 'email', 'info'])
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const db = (ctx: McpContext) => ctx.supabase as unknown as SupabaseClient

export const remember: McpTool = {
  name: 'remember',
  title: 'Remember this',
  description: [
    'Teaches IRC something to keep doing from now on — "remember, Dave at Brush Bros likes it casual", "always copy the assessor in on Allianz make safes", "every time a trade confirms a day, let the homeowner know". It\'s turned into a few takeaways that apply wherever IRC writes or acts (action cards, emails by voice, the chat).',
    'Pass what the user said in full, in their words. Read the takeaways back; if one is wrong, they can say so and you call remember again with the correction.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      what: { type: 'string', description: 'What the user wants remembered, in their words, in full.' },
      about: { type: 'string', description: 'Who or what it\'s about, if clear: a person, a company, a job number.' },
    },
    required: ['what'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  // The same as teaching from an action card
  permission: 'actions.review',

  async run(args, ctx): Promise<McpToolResult> {
    const what = str(args.what).slice(0, MAX_SAID)
    if (!what) return { text: 'What should I remember?', isError: true }
    const about = str(args.about)
    const points = await debrief(db(ctx), {
      tenantId: ctx.tenantId, userId: ctx.userId, feature: OFFICE, said: what,
      situation: { kind: 'remember', about: about || null }, situationText: about ? `Something to remember about ${about}` : 'Something to remember',
      happened: `The owner asked IRC to remember this ${ctx.via === 'chat' ? 'in the app\'s chat' : 'by voice'}.`,
      recordEvent: { sourceTable: undefined, sourceId: undefined, kind: 'remember' },
    })
    if (!points.length) return { text: 'I didn\'t take anything general from that to remember — say it as something to do from now on, e.g. "always…" or "with Dave, …".', data: { takeaways: [] } }
    return { text: spokenTakeaways(points), data: { takeaways: points } }
  },
}

export const getOfficeMemory: McpTool = {
  name: 'get_office_memory',
  title: 'What the office has taught',
  description: [
    'What the owner has taught IRC about people, companies and how the office writes and works (tone with a person, who to copy in, what never to send, workflows) — from the office manual once IRC has written it. Read it BEFORE writing anything in the office\'s voice — an email, a reply, a message — and follow what applies to who it\'s to.',
    'about: the person, company or insurer it\'s for (name or email address), so their page is included.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: { about: { type: 'string', description: 'A person, company or insurer, e.g. "Dave", "Brush Bros", "Suncorp".' } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    // The office manual: how the office writes and its standards, the pages about who it's to,
    // and what's been taught since they were written
    const pages = await listPages(db(ctx), ctx.tenantId).catch(() => [])
    if (pages.length) {
      const about = str(args.about)
      const chosen = pagesFor(pages, { people: about ? [about] : [], insurer: about || null })
        .filter(p => !p.path.startsWith('stages/'))
      // A name, or an email address's name and company parts ("dave@brushbros.com.au" → dave, brushbros)
      const words = about.toLowerCase().split(/[\s@.]+/).filter(w => w.length > 2 && !EMAIL_NOISE.has(w))
      const fresh = (await unmergedLessons(db(ctx), ctx.tenantId, await manualMark(db(ctx), ctx.tenantId)).catch(() => []))
        .filter(l => l.feature === OFFICE && (!words.length || words.some(w => `${l.applies_when} ${l.lesson}`.toLowerCase().includes(w)) || /\b(any|all|every|always|everyone|anyone)\b/i.test(l.applies_when)))
      const text = [
        formatManual(chosen),
        fresh.length ? `TAUGHT SINCE THE MANUAL WAS WRITTEN (follow these where they differ)\n${fresh.map(l => `- When: ${l.applies_when} — ${l.lesson}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n')
      return {
        text: text || 'Nothing in the office manual about that yet.',
        data: { pages: chosen.map(p => ({ path: p.path, title: p.title })), taught_since: fresh, office_pages: OFFICE_PAGES.map(p => p.path) },
      }
    }
    const all = await officeMemory(db(ctx), ctx.tenantId)
    const about = str(args.about).toLowerCase()
    const words = about.split(/\s+/).filter(w => w.length > 2)
    // Lessons about them, and the ones that apply to everything
    const general = /\b(any|all|every|always|everyone|anyone)\b/i
    const rows = about
      ? all.filter(l => words.some(w => `${l.applies_when} ${l.lesson}`.toLowerCase().includes(w)) || general.test(l.applies_when))
      : all
    if (!rows.length) return { text: about ? `Nothing taught about ${str(args.about)} yet.` : 'Nothing taught yet.', data: { lessons: [] } }
    return {
      text: rows.map(l => `- When: ${l.applies_when} — ${l.lesson}`).join('\n'),
      data: { lessons: rows },
    }
  },
}
