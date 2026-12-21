import Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import { offSchema } from '@/lib/ai/response-text'
import { trackAi } from '@/lib/health/ai-usage'
import { logError } from '@/lib/health/errors'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { PLAN_SYSTEM_PROMPT } from '@/lib/plans/planner'
import { REVIEW_MODEL } from '@/lib/learning/review'
import { INSURER_PREFIX, isManualPath, listPages, OFFICE_PAGES, PEOPLE_PREFIX, savePage, STAGE_PAGES, type ManualPage } from './pages'
import { MANUAL_FEATURES, MANUAL_MARK, manualMark } from './read'
import { formatPatterns, officePatterns, patternsKey, type Pattern } from '@/lib/learning/patterns'
import { formatStandards, officeStandards, type Standard } from '@/lib/learning/slips'

// The manual's writer (tech spec §27). Nobody writes the manual by hand:
//   - the first draft (seed) is written once from the last 3 months — what
//     the office did (the activity log), what it wrote (its sent emails), the
//     lessons and office memory, and the workflow IRC's job plans follow;
//   - each night after the learning review, the lessons changed since are
//     merged into the pages they belong on (no change, no model call).
// The code holds the rules whatever the model says: only the manual's own
// pages, no empty pages, every change kept as a version with its reason.

export const MANUAL_MODEL = process.env.MANUAL_MODEL || REVIEW_MODEL
/** How far back the first draft reads (the owner's decision) */
export const SEED_MONTHS = 3
const MAX_ACTIVITY = 1500
const MAX_EMAILS = 120
const MAX_PAGES_PER_RUN = 40

export type WriteResult = { tenantId: string; mode: 'seed' | 'update' | 'skipped'; changed: string[]; reason?: string }

type Written = { path: string; title: string; keys: string[]; body: string; reason: string }

const PAGES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['pages'],
  properties: {
    pages: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'title', 'keys', 'body', 'reason'],
        properties: {
          path: { type: 'string' },
          title: { type: 'string' },
          keys: { type: 'array', items: { type: 'string' } },
          body: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
  },
}

const pageList = () => [
  ...STAGE_PAGES.map(p => `- ${p.path} — "${p.title}": ${p.about}`),
  ...OFFICE_PAGES.map(p => `- ${p.path} — "${p.title}": ${p.about}`),
  `- ${INSURER_PREFIX}<name> — one per insurer the office works with often or has something particular about (contacts, deadlines, what they want copied in or attached)`,
  `- ${PEOPLE_PREFIX}<name> — one per person or company that comes up again and again or that the office has taught something about (trades, assessors, loss adjusters, suppliers): who they are, how to work with them, how to write to them`,
].join('\n')

export const MANUAL_SYSTEM_PROMPT = `You write and keep the office manual of Insurance Repair Co (IRC), a builder doing insurance repairs in Perth: storm and water damage, make safes, assessments, reports, quotes, and repairs by trades. The manual is a staff handbook in plain English — how this office does things, the way a senior person would explain it to a new employee. IRC's AI reads it before it proposes anything (action cards, emails, job plans), and the owner can read it, but nobody edits it by hand: you keep it right.

THE PAGES
${pageList()}

HOW TO WRITE A PAGE
- Plain English, short: what normally happens, in order, as numbered steps or short bullets. Then "Exceptions" for particular insurers, people or kinds of job. Under about 400 words a page.
- Write what the office actually does and has said, not general building or insurance advice. Never invent a contact, a number, a rule or a deadline that the evidence doesn't show.
- The office's own words (lessons marked TAUGHT, things the owner said) are the strongest evidence: keep their meaning, and say them in the page's voice.
- Timing: never take how fast a step should happen from how long the office happened to take — the office is often busy and late. Speed comes from the insurers' deadlines, what the owner has said ("same day"), or "as soon as possible". Put it on the standards page.
- Each thing in one place: a rule about a person goes on their page, a rule about an insurer on theirs, a step on its stage's page, tone and sign-offs on "writing". Don't repeat it elsewhere.
- keys: for a person or insurer page, the lower-case names, email addresses and email domains it's about (e.g. ["dave", "brush bros", "brushbros.com.au", "dave@brushbros.com.au"]), so IRC can find the page from an email. Empty for the other pages.
- reason: one plain line saying what this version changed and why ("First draft from 3 months of jobs and emails", "Added: copy the assessor in on Allianz make safes — the owner said so").
- Midcity is another business that uses the system: leave it out entirely.`

// The first draft is written in two parts at once (it's a long answer): the
// stage and office pages, and the insurer and people pages
const SEED_TASKS = [
  `Write the first draft of the manual's stage pages, standards and writing from the evidence below — every one of them, and no insurer or people pages (those are written separately). A stage the evidence says little about gets a short page with what IRC's job plans already follow (below): that's how the office works today.`,
  `Write the first draft of the manual's insurer and people pages from the evidence below — one for each insurer, person or company the evidence supports — and no stage, standards or writing pages (those are written separately).`,
]
const SEED_PARTS: ((path: string) => boolean)[] = [
  path => !path.startsWith(INSURER_PREFIX) && !path.startsWith(PEOPLE_PREFIX),
  path => path.startsWith(INSURER_PREFIX) || path.startsWith(PEOPLE_PREFIX),
]

const UPDATE_TASK = `The manual exists (CURRENT PAGES). Lessons have changed since it was last written (NEW OR CHANGED LESSONS, and RETIRED LESSONS that no longer hold), or what the office normally does next has (WHAT THE OFFICE NORMALLY DOES NEXT: counts of what followed what on jobs), or the owner set how fast a step should happen (THE OFFICE'S STANDARDS: the standards page says these, in plain words). Merge them in — a stage page's "what normally happens next" can say how often ("7 of 7 times") where a count shows it plainly; never take a timing from the counts: return only the pages that need to change, each in full as it should now read. Merge rather than append — reword a step, add an exception, take out what a retired lesson said. Add a person or insurer page only when a lesson is about them. When nothing in the manual needs to change, return an empty list.`

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const day = (iso: string) => iso.slice(0, 10)
const clip = (s: string | null | undefined, n: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}

/** The model's pages, read defensively: only the manual's own paths, with text */
export function parsePages(text: string): Written[] {
  let raw: unknown
  try { raw = JSON.parse(text) } catch { throw new Error('The manual writer didn\'t answer in the expected form') }
  const list = Array.isArray((raw as { pages?: unknown })?.pages) ? (raw as { pages: Record<string, unknown>[] }).pages : []
  const seen = new Set<string>()
  const out: Written[] = []
  for (const p of list) {
    const path = str(p?.path).toLowerCase()
    const body = str(p?.body)
    if (!isManualPath(path) || !body || seen.has(path)) continue
    seen.add(path)
    out.push({
      path, body, title: str(p.title) || path, reason: str(p.reason),
      keys: Array.isArray(p.keys) ? p.keys.filter((k): k is string => typeof k === 'string') : [],
    })
  }
  return out.slice(0, MAX_PAGES_PER_RUN)
}

type LessonRow = { id: string; feature: string; applies_when: string; lesson: string; source: string | null; status: string; support_count: number; updated_at: string; retired_reason?: string | null }

const lessonLine = (l: LessonRow) => `- [${l.feature === 'office' ? 'office memory' : 'action cards'}${l.source === 'taught' ? ', TAUGHT by the office' : ''}${l.status === 'active' ? `, borne out ${l.support_count}×` : `, retired: ${l.retired_reason ?? ''}`}] When: ${l.applies_when}\n  ${l.lesson.replace(/\n/g, '\n  ')}`

/** The evidence for the first draft: 3 months of what the office did and wrote (Midcity left out) */
async function seedEvidence(db: SupabaseClient, tenantId: string, now: Date): Promise<string> {
  const since = new Date(now)
  since.setMonth(since.getMonth() - SEED_MONTHS)
  const sinceIso = since.toISOString()

  const [activityRes, sentRes, receivedRes, jobsRes] = await Promise.all([
    db.from('activity_log').select('created_at, action, event, summary, via, job_id').eq('tenant_id', tenantId).eq('outcome', 'done')
      .gte('created_at', sinceIso).not('action', 'in', '(mail.view,health.view)').order('created_at', { ascending: true }).limit(MAX_ACTIVITY),
    db.from('communications').select('created_at, contact_name, to_email, subject, body_text, content, job_id').eq('tenant_id', tenantId)
      .eq('type', 'email').eq('direction', 'outbound').gte('created_at', sinceIso).order('created_at', { ascending: false }).limit(400),
    db.from('communications').select('contact_name, from_email, job_id').eq('tenant_id', tenantId)
      .eq('type', 'email').eq('direction', 'inbound').gte('created_at', sinceIso).limit(2000),
    db.from('jobs').select('id, job_number, insurer, phase').eq('tenant_id', tenantId).gte('created_at', new Date(since.getTime() - 180 * 86_400_000).toISOString()).limit(2000),
  ])
  const jobs = new Map(((jobsRes.data ?? []) as { id: string; job_number: string; insurer: string | null; phase: string | null }[]).map(j => [j.id, j]))
  const midcity = (jobId: string | null) => !!jobId && jobs.get(jobId)?.insurer === FIELD_APP_INSURER
  const jobLabel = (jobId: string | null) => {
    const j = jobId ? jobs.get(jobId) : null
    return j ? `${j.job_number}${j.insurer ? ` (${j.insurer})` : ''}` : jobId ? 'a job' : 'no job'
  }

  const activity = ((activityRes.data ?? []) as { created_at: string; action: string; event: string | null; summary: string; via: string; job_id: string | null }[])
    .filter(a => !midcity(a.job_id) && a.action !== 'mail.view' && a.action !== 'health.view')
    .map(a => `${day(a.created_at)} ${jobLabel(a.job_id)} [${a.via}${a.event ? `, ${a.event}` : ''}] ${clip(a.summary, 160)}`)

  const sent = ((sentRes.data ?? []) as { created_at: string; contact_name: string | null; to_email: string | null; subject: string | null; body_text: string | null; content: string | null; job_id: string | null }[])
    .filter(e => !midcity(e.job_id))
  const sample = sent.slice(0, MAX_EMAILS).map(e =>
    `${day(e.created_at)} to ${e.contact_name ?? ''} <${e.to_email ?? ''}> on ${jobLabel(e.job_id)} — "${clip(e.subject, 100)}"\n  ${clip(e.body_text ?? e.content, 700)}`)

  const tally = (rows: { name: string | null; email: string | null }[]) => {
    const n = new Map<string, { name: string; email: string; count: number }>()
    for (const r of rows) {
      const email = (r.email ?? '').toLowerCase().trim()
      if (!email) continue
      const t = n.get(email) ?? { name: r.name ?? '', email, count: 0 }
      t.count++
      n.set(email, t)
    }
    return [...n.values()].sort((a, b) => b.count - a.count).slice(0, 30).map(t => `- ${t.name || '(no name)'} <${t.email}>: ${t.count}`)
  }
  const writtenTo = tally(sent.map(e => ({ name: e.contact_name, email: e.to_email })))
  const heardFrom = tally(((receivedRes.data ?? []) as { contact_name: string | null; from_email: string | null; job_id: string | null }[])
    .filter(e => !midcity(e.job_id)).map(e => ({ name: e.contact_name, email: e.from_email })))
  const insurers = new Map<string, number>()
  for (const j of jobs.values()) if (j.insurer && j.insurer !== FIELD_APP_INSURER) insurers.set(j.insurer, (insurers.get(j.insurer) ?? 0) + 1)

  return [
    `THE WORKFLOW IRC'S JOB PLANS FOLLOW TODAY (written into IRC by hand — the starting point for the stage pages)\n${PLAN_SYSTEM_PROMPT}`,
    `INSURERS (jobs in the last ${SEED_MONTHS + 6} months)\n${[...insurers].sort((a, b) => b[1] - a[1]).map(([k, v]) => `- ${k}: ${v}`).join('\n') || '(none)'}`,
    `WHO THE OFFICE WRITES TO MOST (emails sent, last ${SEED_MONTHS} months)\n${writtenTo.join('\n') || '(none)'}`,
    `WHO WRITES TO THE OFFICE MOST\n${heardFrom.join('\n') || '(none)'}`,
    `WHAT THE OFFICE DID (the who-did-what log, oldest first; [how, action])\n${activity.join('\n') || '(nothing recorded)'}`,
    `EMAILS THE OFFICE SENT (newest first — read these for how the office writes)\n${sample.join('\n') || '(none)'}`,
  ].join('\n\n')
}

async function callWriter(client: Pick<Anthropic, 'beta'>, tenantId: string, task: string, evidence: string): Promise<{ pages: Written[]; model: string; usage: unknown }> {
  // Server-side fallback when a safety check declines (not offered on Haiku)
  const fallback = MANUAL_MODEL.startsWith('claude-haiku') ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' }
  // Streamed: a whole manual is a long answer
  const response = await trackAi({ feature: 'manual-write', provider: 'anthropic', model: MANUAL_MODEL, tenantId }, () => client.beta.messages.stream({
    model: MANUAL_MODEL,
    max_tokens: 48000,
    system: MANUAL_SYSTEM_PROMPT,
    output_config: { effort: 'high', format: { type: 'json_schema', schema: PAGES_SCHEMA } },
    messages: [{ role: 'user', content: `${task}\n\n${evidence}` }],
    ...fallback,
  } as unknown as Parameters<typeof client.beta.messages.stream>[0]).finalMessage())
  if (response.stop_reason === 'refusal') throw new Error('The manual writer declined')
  if (response.stop_reason === 'max_tokens') throw new Error('The manual was cut short')
  if (offSchema(response)) throw new Error('The manual came back in an unexpected form')
  const text = response.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map(b => b.text).join('')
  return { pages: parsePages(text), model: response.model, usage: response.usage }
}

/** The patterns the manual was last written with */
async function lastPatternsKey(db: SupabaseClient, tenantId: string): Promise<string | null> {
  const { data } = await db.from('learning_reviews').select('summary').eq('tenant_id', tenantId).eq('feature', MANUAL_MARK).maybeSingle()
  const k = (data as { summary: { patterns_key?: unknown } | null } | null)?.summary?.patterns_key
  return typeof k === 'string' ? k : null
}

async function setMark(db: SupabaseClient, tenantId: string, reviewedTo: string, stamp: string, model: string, usage: unknown, summary: Record<string, unknown>) {
  const row = { reviewed_to: reviewedTo, ran_at: stamp, model, usage, summary }
  const { data } = await db.from('learning_reviews').select('feature').eq('tenant_id', tenantId).eq('feature', MANUAL_MARK).maybeSingle()
  if (data) await db.from('learning_reviews').update(row).eq('tenant_id', tenantId).eq('feature', MANUAL_MARK)
  else await db.from('learning_reviews').insert({ tenant_id: tenantId, feature: MANUAL_MARK, ...row })
}

/**
 * Writes a company's manual: the first draft when it has none, otherwise
 * merges in the lessons changed since it was last written. Nothing changed:
 * no model call. A failure leaves the mark where it was, so the next run
 * tries again.
 */
export async function writeManual(db: SupabaseClient, opts: { tenantId: string; client?: Pick<Anthropic, 'beta'>; now?: Date; by?: 'nightly' | 'owner' }): Promise<WriteResult> {
  const { tenantId } = opts
  const now = opts.now ?? new Date()
  const stamp = now.toISOString()
  const pages = await listPages(db, tenantId)
  const mark = await manualMark(db, tenantId)
  const seed = !pages.length

  // The lessons it's written from: all active ones for a first draft, else what changed since
  let lq = db.from('learning_lessons').select('id, feature, applies_when, lesson, source, status, support_count, updated_at, retired_reason')
    .eq('tenant_id', tenantId).in('feature', MANUAL_FEATURES)
  if (seed) lq = lq.eq('status', 'active')
  else if (mark) lq = lq.gt('updated_at', mark)
  const { data: lessonData, error: lessonErr } = await lq.order('updated_at', { ascending: true }).limit(300)
  if (lessonErr) throw new Error(lessonErr.message)
  const lessons = (lessonData ?? []) as LessonRow[]
  const newest = lessons.reduce((m, l) => (l.updated_at > m ? l.updated_at : m), mark ?? '')

  // What the office normally does next: merged when a pattern appears or goes
  const patterns: Pattern[] = await officePatterns(db, tenantId, now).catch(err => {
    logError('manual-write', err, { tenantId, detail: { step: 'patterns' } })
    return []
  })
  // How fast each step should happen, as the owner set it (§24.11): the standards page is written from it
  const standards: Standard[] = await officeStandards(db, tenantId).catch(() => [])
  const key = [patternsKey(patterns), standards.filter(x => x.source === 'owner').map(x => `${x.step}=${x.within_hours}`).join(',')].join('#')
  const lastKey = seed ? null : await lastPatternsKey(db, tenantId)
  const patternsChanged = key !== '#' && key !== lastKey

  if (!seed && !lessons.length && !patternsChanged) return { tenantId, mode: 'skipped', changed: [], reason: 'Nothing new to merge' }

  const client = opts.client ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  let out: { pages: Written[]; model: string; usage: unknown }
  if (seed) {
    const evidence = [
      `LESSONS AND OFFICE MEMORY (what the office's decisions and words add up to)\n${lessons.map(lessonLine).join('\n') || '(none yet)'}`,
      await seedEvidence(db, tenantId, now),
      formatPatterns(patterns),
      standards.length ? formatStandards(standards) : '',
    ].filter(Boolean).join('\n\n')
    const parts = await Promise.all(SEED_TASKS.map(task => callWriter(client, tenantId, task, evidence)))
    out = {
      pages: parts.flatMap((part, i) => part.pages.filter(p => SEED_PARTS[i](p.path))),
      model: parts[0].model,
      usage: parts.map(p => p.usage),
    }
    if (!out.pages.some(p => p.path.startsWith('stages/'))) throw new Error('The first draft came back without its stage pages')
  } else {
    const active = lessons.filter(l => l.status === 'active')
    const retired = lessons.filter(l => l.status !== 'active')
    const evidence = [
      `CURRENT PAGES\n${pages.map((p: ManualPage) => `### ${p.path} — "${p.title}"${p.keys?.length ? ` keys: ${JSON.stringify(p.keys)}` : ''}\n${p.body}`).join('\n\n')}`,
      `NEW OR CHANGED LESSONS\n${active.map(lessonLine).join('\n') || '(none)'}`,
      `RETIRED LESSONS (take out what they said)\n${retired.map(lessonLine).join('\n') || '(none)'}`,
      patternsChanged ? formatPatterns(patterns) : '',
      patternsChanged && standards.length ? formatStandards(standards) : '',
    ].filter(Boolean).join('\n\n')
    out = await callWriter(client, tenantId, UPDATE_TASK, evidence)
  }

  const changed: string[] = []
  for (const p of out.pages) {
    try {
      const saved = await savePage(db, tenantId, {
        path: p.path, title: p.title, body: p.body, keys: p.keys, updatedBy: seed ? 'seed' : opts.by ?? 'nightly',
        reason: p.reason || (seed ? `First draft from the last ${SEED_MONTHS} months of jobs and emails` : 'Merged the latest lessons'),
      })
      if (saved) changed.push(p.path)
    } catch (err) {
      logError('manual-write', err, { tenantId, detail: { path: p.path } })
    }
  }
  await setMark(db, tenantId, newest || stamp, stamp, out.model, out.usage, { mode: seed ? 'seed' : 'update', lessons: lessons.length, changed, patterns_key: key })
  return { tenantId, mode: seed ? 'seed' : 'update', changed }
}

/** Days back a company must have been active for the nightly run to write its manual */
const ACTIVE_DAYS = 14

/** The nightly run: every active company's manual, written or brought up to date. One failing doesn't stop the rest */
export async function writeAllManuals(db: SupabaseClient, opts: { client?: Pick<Anthropic, 'beta'>; now?: Date } = {}): Promise<(WriteResult & { error?: string })[]> {
  const now = opts.now ?? new Date()
  const { data } = await db.from('activity_log').select('tenant_id')
    .gte('created_at', new Date(now.getTime() - ACTIVE_DAYS * 86_400_000).toISOString()).limit(5000)
  const tenants = [...new Set(((data ?? []) as { tenant_id: string }[]).map(r => r.tenant_id))]
  const out: (WriteResult & { error?: string })[] = []
  for (const tenantId of tenants) {
    try {
      out.push(await writeManual(db, { tenantId, client: opts.client, now }))
    } catch (err) {
      logError('manual-write', err, { tenantId })
      out.push({ tenantId, mode: 'skipped', changed: [], error: err instanceof Error ? err.message : String(err) })
    }
  }
  return out
}
