import type { SupabaseClient } from '@supabase/supabase-js'
import { formatLessons, OFFICE, type Lesson } from '@/lib/learning/lessons'
import { formatManual, listPages, pagesFor, type ManualAbout, type ManualPage } from './pages'
import { formatStandards, officeStandards } from '@/lib/learning/slips'

// Reading the office manual (tech spec §27). The writer merges the action
// card lessons and the office memory into the pages each night; anything
// taught or learned since is read beside the pages, so it works at once.

/** The lessons the manual is written from */
export const MANUAL_FEATURES = ['action_card', OFFICE]
/** learning_reviews.feature holding how far the manual has merged the lessons */
export const MANUAL_MARK = 'manual'

/** When the manual last merged the lessons (null: never) */
export async function manualMark(db: SupabaseClient, tenantId: string): Promise<string | null> {
  const { data } = await db.from('learning_reviews').select('reviewed_to').eq('tenant_id', tenantId).eq('feature', MANUAL_MARK).maybeSingle()
  return (data as { reviewed_to: string | null } | null)?.reviewed_to ?? null
}

/** Active lessons changed since the manual last merged them, newest first */
export async function unmergedLessons(db: SupabaseClient, tenantId: string, since: string | null, limit = 30): Promise<(Lesson & { feature: string; updated_at: string })[]> {
  let q = db.from('learning_lessons').select('id, feature, applies_when, lesson, support_count, contradict_count, updated_at')
    .eq('tenant_id', tenantId).eq('status', 'active').in('feature', MANUAL_FEATURES)
  if (since) q = q.gt('updated_at', since)
  const { data, error } = await q.order('updated_at', { ascending: false }).limit(limit)
  if (error) throw new Error(error.message)
  return (data ?? []) as (Lesson & { feature: string; updated_at: string })[]
}

/**
 * The manual pages that apply, and what's been taught since they were last
 * written, as the AI reads them. null when the company has no manual yet
 * (the caller reads the lessons as before). Never throws.
 */
export async function manualLearning(db: SupabaseClient, tenantId: string, about: ManualAbout, opts: { pages?: ManualPage[] } = {}): Promise<string | null> {
  try {
    const all = opts.pages ?? await listPages(db, tenantId)
    if (!all.length) return null
    const fresh = await unmergedLessons(db, tenantId, await manualMark(db, tenantId))
    const since = formatLessons(fresh).replace(/^LESSONS FROM THE OFFICE'S PAST DECISIONS/, 'TAUGHT OR LEARNED SINCE THE MANUAL WAS LAST WRITTEN (newer than the manual: where they differ, follow these)')
    // How fast each step should happen, as the owner set it — a card due by then is urgent (§24.11)
    const set = (await officeStandards(db, tenantId).catch(() => [])).filter(x => x.source === 'owner')
    return [formatManual(pagesFor(all, about)), since, set.length ? formatStandards(set) : ''].filter(Boolean).join('\n\n')
  } catch (err) {
    console.error('[manual] not read:', err)
    return null
  }
}
