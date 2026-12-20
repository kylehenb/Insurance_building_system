import type { SupabaseClient } from '@supabase/supabase-js'
import { logError } from '@/lib/health/errors'
import { permissionLevel } from '@/lib/permissions/resolve'
import { SITUATION_LABELS, isSituationType, stagesFor } from '@/lib/learning/stages'
import { STAGE_SWITCH } from '@/lib/learning/promote'
import { isSpotCheck } from './auto-confirm'
import { CARD_COLUMNS, THEN_TOOL, type ActionCard } from './cards'
import { confirmCard } from './confirm'
import { recordAutoRun } from './undo-auto'

// A job's card after the planner has written it (tech spec §24.13), by its
// type's stage:
// - supervised: IRC prepared it for the owner to check — their phone is told
//   straight away ("Ready to check: …");
// - alone: it runs by itself, as the owner who let it, and shows in Done for
//   you with Undo — except one in ten (the spot check), which comes to the
//   owner like a supervised card so its record keeps being tested;
// - watch: nothing (the card shows only what's going on).

export type StageCardResult = 'notified' | 'ran' | 'none'

/** The card's steps that haven't run: what a supervised card asks the owner to check, or an alone card runs */
const openSteps = (c: ActionCard) => c.steps.filter(s => !s.ran_at && !s.status && s.tool !== THEN_TOOL)

/** One spot check per version of a job's card (the card is rewritten in place, so its id alone would always say the same) */
const spotKey = (c: ActionCard) => `${c.id}:${c.steps.map(s => s.id).join(',')}`

async function ready(db: SupabaseClient, card: ActionCard, job: string): Promise<void> {
  const { notifyPhoneUsers } = await import('@/lib/phone/push')
  const first = openSteps(card).map(s => s.summary).slice(0, 2).join('; ')
  await notifyPhoneUsers(db as never, card.tenant_id, 'actions.review', {
    title: `Ready to check: ${job}`,
    body: `${card.title}${first ? ` — ${first}` : ''}`.slice(0, 240),
    url: '/m/actions', tag: `card-${card.job_id}`,
  })
}

/**
 * Acts on a job's card by its type's stage, once the planner has written it
 * with new steps. Never throws: a notification or run that fails is logged,
 * and the card stays for the owner.
 */
export async function afterJobCard(db: SupabaseClient, tenantId: string, jobId: string, opts: { newSteps: number; told?: boolean } = { newSteps: 0 }): Promise<StageCardResult> {
  if (!opts.newSteps) return 'none'
  try {
    const { data } = await db.from('action_queue').select(CARD_COLUMNS)
      .eq('tenant_id', tenantId).eq('job_id', jobId).eq('source', 'plan').in('status', ['pending', 'failed']).limit(1)
    const card = ((data as ActionCard[] | null) ?? [])[0]
    const type = card?.situation?.type
    if (!card || !isSituationType(type) || card.starred_by || !openSteps(card).length) return 'none'
    const row = (await stagesFor(db, tenantId))[type]
    if (row.stage === 'watch') return 'none'
    const { data: jobRow } = await db.from('jobs').select('job_number').eq('id', jobId).maybeSingle()
    const job = (jobRow as { job_number: string } | null)?.job_number ?? 'a job'

    // Redone at the owner's word, or a spot check: theirs to check
    const runs = row.stage === 'alone' && !opts.told && card.steps.every(s => !s.ran_at) && !isSpotCheck(spotKey(card))
    // It runs as the owner who let it, who must still be allowed to confirm cards
    const actor = runs && row.changed_by && (await permissionLevel(tenantId, row.changed_by, 'actions.review')) === 'allowed' ? row.changed_by : null
    if (!actor) {
      await ready(db, card, job)
      return 'notified'
    }
    const done = await confirmCard(tenantId, actor, card.id, openSteps(card).map(s => ({ id: s.id })), { db, auto: true })
    await recordAutoRun(db, done, [{ feature: STAGE_SWITCH, kind: type }], actor)
    // What's next on the job: left for the minute planner (one card running by itself can't set off a chain here)
    if (done.status === 'done') {
      const { afterCardText } = await import('@/lib/plans/run')
      await db.rpc('add_job_plan_signal', { p_job: jobId, p_tenant: tenantId, p_kind: 'done', p_text: afterCardText(done, 'done').slice(0, 1200) })
    }
    const { notifyPhoneUsers } = await import('@/lib/phone/push')
    await notifyPhoneUsers(db as never, tenantId, 'actions.review', {
      title: `Done by IRC: ${job}`,
      body: `${card.title} (${SITUATION_LABELS[type].toLowerCase()}). Undo it from Done for you if it shouldn't have gone.`.slice(0, 240),
      url: '/m/actions', tag: `card-${jobId}`,
    })
    return 'ran'
  } catch (err) {
    await logError('card-stages', err, { tenantId, jobId })
    return 'none'
  }
}
