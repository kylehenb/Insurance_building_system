import type { SupabaseClient } from '@supabase/supabase-js'
import { logError } from '@/lib/health/errors'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'

// The nightly tidy (tech spec §24.5, "Keeping it clean"), after the review,
// no model calls:
// 1. Lessons about one job end with the job. A lesson whose "when" names
//    jobs (IRC1068) is retired once every job it names has closed, and comes
//    back if one reopens.
// 2. A silent edit is asked about once. When the office changed a card
//    before it went and said nothing about why, IRC can't tell a habit from a
//    one-off — so it asks, once, in the next briefing: "always like that, or
//    just this once?" The answer comes back through pass_on and the sort
//    (lib/learning/sort.ts) keeps it as a lesson or as a one-off.

const JOB_NUMBER = /\bIRC\d{3,6}\b/gi
const JOB_CLOSED = 'The job it was about closed'

/** Silent edits asked about in one night, at most (newest first) */
export const MAX_EDIT_QUESTIONS = 3
/** How far back a silent edit is still worth asking about */
const EDIT_LOOK_BACK_DAYS = 3

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

/** Retires lessons about jobs that have all closed, and brings back ones whose job reopened. Returns how many of each. Never throws */
export async function tidyJobLessons(db: SupabaseClient, tenantId: string, now = new Date()): Promise<{ retired: number; restored: number }> {
  const out = { retired: 0, restored: 0 }
  try {
    const { data } = await db.from('learning_lessons').select('id, applies_when, status, retired_reason').eq('tenant_id', tenantId)
    const lessons = ((data ?? []) as { id: string; applies_when: string; status: string; retired_reason: string | null }[])
      .map(l => ({ ...l, jobs: [...new Set((l.applies_when.match(JOB_NUMBER) ?? []).map(j => j.toUpperCase()))] }))
      .filter(l => l.jobs.length && (l.status === 'active' || l.retired_reason?.startsWith(JOB_CLOSED)))
    if (!lessons.length) return out
    const numbers = [...new Set(lessons.flatMap(l => l.jobs))]
    const { data: jobRows } = await db.from('jobs').select('job_number, phase').eq('tenant_id', tenantId).in('job_number', numbers)
    const phase = new Map(((jobRows ?? []) as { job_number: string; phase: string | null }[]).map(j => [j.job_number.toUpperCase(), j.phase]))
    const stamp = now.toISOString()
    for (const l of lessons) {
      // Only jobs that exist count: a lesson naming no real job is left alone
      const known = l.jobs.filter(j => phase.has(j))
      if (!known.length) continue
      const allClosed = known.every(j => phase.get(j) === 'closed')
      if (l.status === 'active' && allClosed) {
        await db.from('learning_lessons').update({ status: 'retired', retired_reason: `${JOB_CLOSED} (${known.join(', ')})`, updated_at: stamp }).eq('tenant_id', tenantId).eq('id', l.id)
        out.retired++
      } else if (l.status !== 'active' && !allClosed) {
        await db.from('learning_lessons').update({ status: 'active', retired_reason: null, updated_at: stamp }).eq('tenant_id', tenantId).eq('id', l.id)
        out.restored++
      }
    }
  } catch (err) {
    await logError('learning-tidy', err, { tenantId, detail: { step: 'job lessons' } })
  }
  return out
}

type EditEvent = { id: string; source_id: string | null; situation: Record<string, string | null> | null; situation_text: string | null; changes: string[] | null; user_id: string | null; created_at: string }

/**
 * Holds a question for the briefing about each recent card the office
 * changed without saying why — once per card, a few a night. Returns how
 * many it asked. Never throws.
 */
export async function askAboutSilentEdits(db: SupabaseClient, tenantId: string, now = new Date()): Promise<number> {
  try {
    const since = new Date(now.getTime() - EDIT_LOOK_BACK_DAYS * 86_400_000).toISOString()
    const { data } = await db.from('learning_events').select('id, source_id, situation, situation_text, changes, user_id, created_at')
      .eq('tenant_id', tenantId).eq('feature', 'action_card').eq('outcome', 'edited').gte('created_at', since)
      .order('created_at', { ascending: false }).limit(30)
    // Midcity's cards are another business's: never asked about here
    const edits = ((data ?? []) as EditEvent[]).filter(e => e.source_id && (e.changes ?? []).length && e.situation?.insurer !== FIELD_APP_INSURER)
    if (!edits.length) return 0
    const cardIds = [...new Set(edits.map(e => e.source_id!))]

    // Said something about it already (a comment, an instruction): nothing to ask
    const { data: said } = await db.from('learning_events').select('source_id')
      .eq('tenant_id', tenantId).eq('feature', 'action_card').eq('outcome', 'instructed').in('source_id', cardIds)
    const explained = new Set(((said ?? []) as { source_id: string }[]).map(r => r.source_id))
    // Asked already
    const { data: asked } = await db.from('learning_questions').select('during').eq('tenant_id', tenantId).ilike('during', '%(card %').limit(500)
    const askedAbout = new Set(((asked ?? []) as { during: string | null }[]).flatMap(q => [...(q.during ?? '').matchAll(/\(card ([0-9a-f-]{36})\)/g)].map(m => m[1])))

    const { data: cards } = await db.from('action_queue').select('id, title').eq('tenant_id', tenantId).in('id', cardIds)
    const titles = new Map(((cards ?? []) as { id: string; title: string }[]).map(c => [c.id, c.title]))

    let count = 0
    const seen = new Set<string>()
    for (const e of edits) {
      const id = e.source_id!
      if (count >= MAX_EDIT_QUESTIONS || seen.has(id) || explained.has(id) || askedAbout.has(id)) continue
      seen.add(id)
      const changes = (e.changes ?? []).map(c => clip(c, 160))
      const what = changes.slice(0, 2).join('; ') + (changes.length > 2 ? ` (and ${changes.length - 2} more)` : '')
      const title = titles.get(id) ?? e.situation_text ?? 'a card'
      const who = e.situation?.sender_name || e.situation?.sender_email || e.situation?.insurer || null
      await db.from('learning_questions').insert({
        tenant_id: tenantId, user_id: e.user_id,
        question: `On "${clip(title, 120)}" you changed it before it went: ${what}. Is that how it should always be${who ? ` with ${who}` : ''}, or was it just this once?`,
        said: clip((e.changes ?? []).join('\n'), 1500),
        about: who, during: `Card "${clip(title, 120)}" (card ${id}) — ${e.situation_text ?? ''}`.slice(0, 500),
        stakes: 'low', ask: 'briefing', status: 'open', pending: [], lesson_ids: [],
      })
      count++
    }
    return count
  } catch (err) {
    await logError('learning-tidy', err, { tenantId, detail: { step: 'silent edits' } })
    return 0
  }
}
