import type { SupabaseClient } from '@supabase/supabase-js'
import type { Phase } from '@/lib/jobs/phase-labels'

// The office manual (tech spec §27; docs/self-improving-office-plan.md Phase 1):
// plain-English pages of how the office works — a staff handbook IRC writes
// and keeps up to date by itself from what the office does and says (the
// writer, writer.ts). Nobody edits it by hand. The AI reads only the pages
// that apply to what it's doing: the stage the job is at, its insurer, the
// people involved, and the office's standards and way of writing.
//
// The lessons (lib/learning) stay as the evidence behind the pages. Lessons
// about action cards and the office memory are merged into the manual each
// night; the ones taught since the last merge are read beside the pages, so
// what the owner says still works from the next proposal on.

/** One page per stage of a job, in the order a job goes through them — the job's phase picks its page */
export const STAGE_PAGES: { path: string; title: string; phase: Phase | null; about: string }[] = [
  { path: 'stages/1-new-order', title: 'New orders', phase: null, about: 'An insurer\'s order comes in: lodging it, the first contact with the homeowner' },
  { path: 'stages/2-attendance', title: 'Booking and attending', phase: 'awaiting_attendance', about: 'Booking the inspection, attending, the field app' },
  { path: 'stages/3-report-and-quote', title: 'Report and quote', phase: 'assessment', about: 'Writing the report and quote, and submitting them to the insurer' },
  { path: 'stages/4-insurer-decision', title: 'Waiting on the insurer', phase: 'awaiting_decision', about: 'Waiting on the insurer\'s decision: chasing, approvals, declines' },
  { path: 'stages/5-signature', title: 'Quote approved: signature and excess', phase: 'awaiting_signature', about: 'After approval: sending for signature, the excess, confirming it' },
  { path: 'stages/6-repairs', title: 'Repairs', phase: 'in_repair', about: 'Work orders, booking trades in order, the homeowner and insurer kept informed, sign-off' },
  { path: 'stages/7-invoicing', title: 'Invoicing', phase: 'invoicing', about: 'Trade invoices in, the final invoice to the insurer with the clearance certificate' },
  { path: 'stages/8-closing', title: 'Finished and closing jobs', phase: 'closed', about: 'Finished: all invoiced, only payment to be recorded. Closed: complete, declined, cancelled or no decision' },
]

/** Pages about the whole office, read with every stage */
export const OFFICE_PAGES: { path: string; title: string; about: string }[] = [
  { path: 'standards', title: 'Standards', about: 'How fast each step should happen, the insurers\' deadlines, and the owner\'s preferences about how IRC works with him (including when to ask him things)' },
  { path: 'writing', title: 'How the office writes', about: 'Tone, length, greetings and sign-offs, who gets copied in, what never to send' },
]

export const PEOPLE_PREFIX = 'people/'
export const INSURER_PREFIX = 'insurers/'

export type ManualPage = {
  id: string
  path: string
  title: string
  body: string
  keys: string[]
  version: number
  updated_by: string
  updated_at: string
}

export type ManualVersion = {
  id: string
  page_id: string
  path: string
  version: number
  title: string
  body: string
  updated_by: string
  reason: string | null
  created_at: string
}

const PAGE_COLUMNS = 'id, path, title, body, keys, version, updated_by, updated_at'

/** A name made safe for a page path: "Brush Bros Painting" → brush-bros-painting */
export function slug(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
}

/** Whether a path is one the manual has: a stage, an office page, or a person / insurer page */
export function isManualPath(path: string): boolean {
  if (STAGE_PAGES.some(p => p.path === path) || OFFICE_PAGES.some(p => p.path === path)) return true
  const m = path.match(/^(people|insurers)\/([a-z0-9-]+)$/)
  return !!m && m[2].length > 0 && m[2].length <= 60
}

/** The page for a job's phase (no job, or not lodged yet: new orders) */
export function stagePageFor(phase: string | null | undefined): string {
  // Finished shares the closing page
  return (STAGE_PAGES.find(p => p.phase === (phase === 'finished' ? 'closed' : phase)) ?? STAGE_PAGES[0]).path
}

/** Every page, in handbook order: stages, office pages, then insurers and people by name */
export async function listPages(db: SupabaseClient, tenantId: string): Promise<ManualPage[]> {
  const { data, error } = await db.from('manual_pages').select(PAGE_COLUMNS).eq('tenant_id', tenantId).limit(500)
  if (error) throw new Error(error.message)
  return sortPages((data ?? []) as ManualPage[])
}

const ORDER = [...STAGE_PAGES.map(p => p.path), ...OFFICE_PAGES.map(p => p.path)]
export function sortPages(pages: ManualPage[]): ManualPage[] {
  const rank = (p: ManualPage) => {
    const i = ORDER.indexOf(p.path)
    if (i >= 0) return i
    return ORDER.length + (p.path.startsWith(INSURER_PREFIX) ? 0 : 1)
  }
  return [...pages].sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title))
}

export async function getPage(db: SupabaseClient, tenantId: string, path: string): Promise<ManualPage | null> {
  const { data } = await db.from('manual_pages').select(PAGE_COLUMNS).eq('tenant_id', tenantId).eq('path', path).maybeSingle()
  return (data as ManualPage | null) ?? null
}

/** A page's earlier versions, newest first — or the latest changes across the manual ("what changed") */
export async function pageHistory(db: SupabaseClient, tenantId: string, opts: { path?: string; limit?: number } = {}): Promise<ManualVersion[]> {
  let q = db.from('manual_page_versions').select('id, page_id, path, version, title, body, updated_by, reason, created_at').eq('tenant_id', tenantId)
  if (opts.path) q = q.eq('path', opts.path)
  const { data, error } = await q.order('created_at', { ascending: false }).limit(opts.limit ?? 50)
  if (error) throw new Error(error.message)
  return (data ?? []) as ManualVersion[]
}

/** Whether a company has a manual yet */
export async function hasManual(db: SupabaseClient, tenantId: string): Promise<boolean> {
  const { data } = await db.from('manual_pages').select('id').eq('tenant_id', tenantId).limit(1)
  return !!(data && (data as unknown[]).length)
}

const MAX_BODY = 8000
const MAX_KEYS = 20

/**
 * Saves a page as a new version, keeping the one it replaces. Unchanged
 * text: nothing saved. Returns whether it changed.
 */
export async function savePage(db: SupabaseClient, tenantId: string, page: {
  path: string; title: string; body: string; keys?: string[]; updatedBy: 'seed' | 'nightly' | 'owner'; reason: string
}): Promise<boolean> {
  if (!isManualPath(page.path)) throw new Error(`Not a manual page: ${page.path}`)
  const body = page.body.trim().slice(0, MAX_BODY)
  const title = page.title.trim().slice(0, 120) || page.path
  const keys = [...new Set((page.keys ?? []).map(k => k.trim().toLowerCase()).filter(Boolean))].slice(0, MAX_KEYS)
  if (!body) return false
  const now = new Date().toISOString()
  const current = await getPage(db, tenantId, page.path)
  if (current && current.body === body && current.title === title && sameKeys(current.keys, keys)) return false

  let pageId: string
  let version: number
  if (current) {
    version = current.version + 1
    const { error } = await db.from('manual_pages').update({ title, body, keys, version, updated_by: page.updatedBy, updated_at: now })
      .eq('tenant_id', tenantId).eq('id', current.id)
    if (error) throw new Error(error.message)
    pageId = current.id
  } else {
    version = 1
    const { data, error } = await db.from('manual_pages').insert({ tenant_id: tenantId, path: page.path, title, body, keys, version, updated_by: page.updatedBy, updated_at: now })
      .select('id').single()
    if (error || !data) throw new Error(error?.message ?? 'Page not saved')
    pageId = (data as { id: string }).id
  }
  await db.from('manual_page_versions').insert({
    tenant_id: tenantId, page_id: pageId, path: page.path, version, title, body, updated_by: page.updatedBy, reason: page.reason.trim().slice(0, 500) || null,
  })
  return true
}

const sameKeys = (a: string[] | null, b: string[]) => (a ?? []).length === b.length && (a ?? []).every(k => b.includes(k))

/** What a piece of work is about: the job's phase and insurer, and the people involved */
export type ManualAbout = {
  /** The job's phase; null: not on a job (new orders); undefined: unknown (no stage page) */
  phase?: string | null
  /** The job's insurer, when it's about a job */
  insurer?: string | null
  /** Names, email addresses or companies involved (the sender, who it's to) */
  people?: (string | null | undefined)[]
  /** All stage pages, not just the job's own */
  allStages?: boolean
  /** The next stage's page too (a job plan looks ahead) */
  withNext?: boolean
}

/** Does a person / insurer page's keys (or title) match any of the words given? */
function matches(page: ManualPage, wanted: string[]): boolean {
  const keys = [...(page.keys ?? []), page.title.toLowerCase(), page.path.split('/')[1]?.replace(/-/g, ' ') ?? '']
  return wanted.some(w => keys.some(k => k && (k === w || (w.length > 3 && (k.includes(w) || w.includes(k))))))
}

/** Words to match pages by: each name, the email, and the email's domain */
function lookFor(values: (string | null | undefined)[]): string[] {
  const out = new Set<string>()
  for (const v of values) {
    const s = (v ?? '').trim().toLowerCase()
    if (!s) continue
    out.add(s)
    const at = s.indexOf('@')
    if (at > 0) {
      out.add(s.slice(0, at))
      out.add(s.slice(at + 1))
      out.add(s.slice(at + 1).split('.')[0])
    }
  }
  return [...out].filter(w => w.length > 1)
}

/** The pages that apply: the stage's page, the office pages, and the insurer's and people's pages */
export function pagesFor(all: ManualPage[], about: ManualAbout): ManualPage[] {
  const stages = new Set<string>()
  if (about.phase !== undefined) {
    const i = STAGE_PAGES.findIndex(p => p.path === stagePageFor(about.phase))
    stages.add(STAGE_PAGES[i].path)
    if (about.withNext && STAGE_PAGES[i + 1]) stages.add(STAGE_PAGES[i + 1].path)
  }
  const insurer = lookFor([about.insurer])
  const people = lookFor(about.people ?? [])
  return sortPages(all.filter(p => {
    if (p.path.startsWith('stages/')) return about.allStages || stages.has(p.path)
    if (OFFICE_PAGES.some(o => o.path === p.path)) return true
    if (p.path.startsWith(INSURER_PREFIX)) return insurer.length > 0 && matches(p, insurer)
    if (p.path.startsWith(PEOPLE_PREFIX)) return people.length > 0 && matches(p, people)
    return false
  }))
}

/** The pages as the AI reads them; '' when there are none */
export function formatManual(pages: ManualPage[]): string {
  if (!pages.length) return ''
  return `THE OFFICE MANUAL (how this office works — the office's own way, kept up to date from what it does and says. Follow it where it applies; THE OFFICE'S INSTRUCTIONS on this piece of work outweigh it)

${pages.map(p => `## ${p.title} (${p.path})\n${p.body}`).join('\n\n')}`
}
