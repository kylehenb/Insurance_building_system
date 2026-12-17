import type { SupabaseClient } from '@supabase/supabase-js'
import { logError } from '@/lib/health/errors'

// Settled rules into code (tech spec §24.5, "Settled rules become code"). A
// lesson followed again and again and never contradicted has stopped being
// a judgement call: as plain code or a template it's cheaper, can be tested
// and can't drift. The nightly review finds them and puts each to the owner
// once as a health suggestion (§25.5, kind automation): accepted, it's built
// in code and marked done; dismissed, it isn't raised again. The lesson
// itself stays in use until then. One-job lessons, provisional ones and
// those still being argued with are never settled.

/** Followed this many times or more */
export const SETTLED_SUPPORT = 5
/** And in use this long */
export const SETTLED_DAYS = 21
/** Put to the owner at most this many a night */
export const MAX_NOMINATIONS = 3

const JOB_NUMBER = /\bIRC\d{3,6}\b/i

export type SettledLesson = { id: string; feature: string; applies_when: string; lesson: string; support_count: number; created_at: string; suggestion: { id: string; status: string } | null }

type LessonRow = { id: string; feature: string; applies_when: string; lesson: string; support_count: number; contradict_count: number; provisional: boolean | null; created_at: string }

/** The evidence id a nomination carries, so a lesson is put to the owner only once */
export const lessonRef = (id: string) => `lesson:${id}`

/** Settled lessons, most followed first, with the suggestion each was put to the owner as (if any) */
export async function settledLessons(db: SupabaseClient, tenantId: string, now = new Date()): Promise<SettledLesson[]> {
  const before = new Date(now.getTime() - SETTLED_DAYS * 86_400_000).toISOString()
  const [{ data, error }, { data: suggestions }] = await Promise.all([
    db.from('learning_lessons').select('id, feature, applies_when, lesson, support_count, contradict_count, provisional, created_at')
      .eq('tenant_id', tenantId).eq('status', 'active').gte('support_count', SETTLED_SUPPORT).eq('contradict_count', 0).lte('created_at', before)
      .order('support_count', { ascending: false }).limit(200),
    db.from('health_suggestions').select('id, status, evidence').eq('tenant_id', tenantId).eq('kind', 'automation').limit(1000),
  ])
  if (error) throw new Error(error.message)
  const byLesson = new Map<string, { id: string; status: string }>()
  for (const s of (suggestions ?? []) as { id: string; status: string; evidence: { id?: string }[] | null }[]) {
    for (const f of s.evidence ?? []) if (f?.id?.startsWith('lesson:')) byLesson.set(f.id, { id: s.id, status: s.status })
  }
  return ((data ?? []) as LessonRow[])
    .filter(l => !l.provisional && !JOB_NUMBER.test(l.applies_when) && !JOB_NUMBER.test(l.lesson))
    .map(l => ({ id: l.id, feature: l.feature, applies_when: l.applies_when, lesson: l.lesson, support_count: l.support_count, created_at: l.created_at, suggestion: byLesson.get(lessonRef(l.id)) ?? null }))
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const day = (iso: string) => new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Australia/Perth' })

/** Puts settled lessons not yet put to the owner as health suggestions (the nightly review). Never throws */
export async function nominateSettledRules(db: SupabaseClient, tenantId: string, now = new Date()): Promise<number> {
  try {
    const fresh = (await settledLessons(db, tenantId, now)).filter(l => !l.suggestion).slice(0, MAX_NOMINATIONS)
    let added = 0
    for (const l of fresh) {
      const { error } = await db.from('health_suggestions').insert({
        tenant_id: tenantId,
        title: clip(`Make it permanent: ${l.lesson}`, 160),
        why: `IRC has followed this ${l.support_count} times since ${day(l.created_at)} and it has never been contradicted (${l.feature.replace(/_/g, ' ')}: when ${l.applies_when}). As plain code or a template it's cheaper, can be tested and can't drift, and the AI is left for the judgement calls. Accept to have it built; it stays a lesson until then.`,
        kind: 'automation', effort: 'small',
        evidence: [{ id: lessonRef(l.id), text: `Lesson (${l.feature}): when ${l.applies_when} — ${l.lesson}` }],
      })
      if (error) throw new Error(error.message)
      added++
    }
    return added
  } catch (err) {
    await logError('learning-settled', err, { tenantId })
    return 0
  }
}
