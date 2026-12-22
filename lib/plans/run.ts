import type Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import { THEN_TOOL, type ActionCard } from '@/lib/actions/cards'
import { isFieldAppJob } from '@/lib/jobs/field-app'
import { mailDb } from '@/lib/mail/sync'
import { AI_FEATURE, planJob, type PlanResult } from './planner'
import { triageJob } from './triage'
import { fillJobThreads } from '@/lib/communications/fill-thread'
import type { JobPlan } from './plan'
import { nextQuietLook, overdue, parkedPhase } from './moves'
import { planSettings, plansOn, plansTenants } from './settings'
import { isDonePhase } from '@/lib/jobs/phase-labels'

// When a job's plan is made again (tech spec §26):
// - something happened on it (job_plan_signals, marked by the database when
//   an email or note lands on the job or something is done on it, and here
//   when a wait, check, promise or visit on it comes due) and it has since
//   gone quiet for a minute and a half (trades often send two emails back to
//   back) with nobody on its page, or a quarter of an hour has passed;
// - the time its plan said to look again has come (jobs.plan_due_at);
// - straight away, from the chat: after the owner says yes to the job's card,
//   asks IRC to look again, or is about to hear a job whose plan is behind.
// Each goes through the cheap first look (triage.ts) first: nothing changed,
// a small change, or a big one. The minute cron runs it. A company's plans a
// Perth day are capped.

/** No change on the job for this long: it's gone quiet */
export const QUIET_MS = 90_000
/** Planned by then whatever, so a busy job still gets looked at */
export const MAX_WAIT_MS = 15 * 60_000
/** A planned look that changed nothing looks again after this long, so a quiet job is never dropped */
export const NEXT_LOOK_MS = 7 * 86_400_000
/** The job page says it's open every minute; seen within this, someone's on it */
const PRESENT_MS = 2 * 60_000
/** Someone on the job's page holds its look back only this long, so the card catches up while they work */
export const PRESENT_MAX_MS = 3 * 60_000

type SignalRow = { job_id: string; tenant_id: string; first_at: string; last_at: string; signals: { at: string; kind: string; text: string }[] | null }

export function readyToPlan(row: { first_at: string; last_at: string }, lastSeen: string | null, at = new Date()): boolean {
  const t = at.getTime()
  if (t - Date.parse(row.first_at) >= MAX_WAIT_MS) return true
  if (t - Date.parse(row.last_at) < QUIET_MS) return false
  return !lastSeen || t - Date.parse(lastSeen) >= PRESENT_MS || t - Date.parse(row.first_at) >= PRESENT_MAX_MS
}

/** AI requests the planner made for this company today (Perth day) */
async function callsToday(db: SupabaseClient, tenantId: string, at: Date): Promise<number> {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Perth' }).format(at)
  const { count } = await db.from('ai_calls').select('id', { count: 'exact', head: true })
    .eq('tenant_id', tenantId).eq('feature', AI_FEATURE).gte('created_at', new Date(`${day}T00:00:00+08:00`).toISOString())
  return count ?? 0
}

type Signal = { at: string; kind: string; text: string }

/** When to look again at a job whose look made no new plan. Keeps a date it already has */
async function setNextLook(db: SupabaseClient, jobId: string, plan: JobPlan | null, at: Date): Promise<void> {
  // Parked with no date on purpose: it waits for something to happen
  if (plan?.turn === 'parked' && !plan.next_look_at) return
  await db.from('jobs').update({ plan_due_at: nextQuietLook(plan, at, NEXT_LOOK_MS) }).eq('id', jobId).is('plan_due_at', null)
}

/**
 * The first look, then the plan at the size it said — or nothing, when what
 * happened changes nothing (the job's card stays as it is). size skips the
 * first look (the owner asked for a fresh look: big).
 */
export async function lookAtJob(db: SupabaseClient, tenantId: string, jobId: string, opts: { client?: Pick<Anthropic, 'beta'>; at?: Date; signals: Signal[]; size?: 'small' | 'big' }): Promise<PlanResult & { size: 'none' | 'small' | 'big'; why?: string }> {
  const { data } = await db.from('jobs').select('id, job_number, insurer, plan, phase').eq('tenant_id', tenantId).eq('id', jobId).maybeSingle()
  const job = data as { id: string; job_number: string; insurer: string | null; plan: JobPlan | null; phase: string | null } | null
  if (!job || isFieldAppJob(job)) return { jobId, job: job?.job_number ?? '', made: false, size: 'none' }
  // Every message of the job's conversations on the feed first, so the first
  // look sees what was missing too (planJob is then told not to do it again)
  await fillJobThreads(db, tenantId, jobId)
  const sorted = opts.size ? { size: opts.size, why: '' } : await triageJob(db, { tenantId, jobId, jobNumber: job.job_number, plan: job.plan, signals: opts.signals, client: opts.client })
  if (sorted.size === 'none') {
    // No new plan means no new date: a job with none gets one, so it's never dropped
    if (!isDonePhase(job.phase)) await setNextLook(db, jobId, job.plan, opts.at ?? new Date())
    return { jobId, job: job.job_number, made: false, size: 'none', why: sorted.why }
  }
  const out = await planJob(db, tenantId, jobId, { client: opts.client, at: opts.at, signals: opts.signals, size: sorted.size, hint: sorted.why || undefined, fill: false })
  return { ...out, size: sorted.size, why: sorted.why }
}

/**
 * Plans a job now, from the chat: takes whatever was waiting to be planned on
 * it (so the minute cron doesn't do it again), adds what was just done, and
 * looks. Returns the job's card as it now stands. Never throws.
 */
export async function planNow(db: SupabaseClient, tenantId: string, jobId: string, opts: { client?: Pick<Anthropic, 'beta'>; at?: Date; did?: string; size?: 'small' | 'big' } = {}): Promise<{ result: PlanResult & { size: string; why?: string }; card: { id: string; title: string; description: string | null; steps: { id: string; summary: string; ran_at?: string | null }[] } | null } | null> {
  try {
    if (!(await plansOn(db, tenantId))) return null
    const at = opts.at ?? new Date()
    const { data: taken } = await db.from('job_plan_signals').delete().eq('tenant_id', tenantId).eq('job_id', jobId).select('signals')
    const signals: Signal[] = ((taken as { signals: Signal[] | null }[] | null) ?? []).flatMap(r => r.signals ?? [])
    if (opts.did) signals.push({ at: at.toISOString(), kind: 'done', text: opts.did.slice(0, 1200) })
    const result = await lookAtJob(db, tenantId, jobId, { client: opts.client, at, signals, size: opts.size })
    const { data: cards } = await db.from('action_queue').select('id, title, description, steps')
      .eq('tenant_id', tenantId).eq('job_id', jobId).eq('source', 'plan').in('status', ['pending', 'failed']).limit(1)
    return { result, card: ((cards as never[] | null) ?? [])[0] ?? null }
  } catch (err) {
    console.error(`[job-plan] plan now failed for ${jobId}:`, err)
    return null
  }
}

/** What was just done with a card, for the job's planner: what ran, the then-steps to prepare, or that it was cleared */
export function afterCardText(card: Pick<ActionCard, 'title' | 'steps'>, how: 'done' | 'cleared', reason?: string | null): string {
  if (how === 'cleared') {
    const said = (reason ?? '').replace(/_/g, ' ')
    const what = /^done/.test(said) ? 'they dealt with it another way. Take it as done, and don\'t put it back'
      : /not needed|wrong/.test(said) ? 'it isn\'t wanted. Don\'t put it straight back; if something else is the right next move, give that. If the job still can\'t move on without it, park it (parked_for owner_said): it comes up again in two weeks'
      : 'it\'s dealt with or not wanted. Don\'t put it back unless something new needs it'
    return `The office cleared the card "${card.title}"${said ? ` (${said})` : ''}: ${what}. What's next on the job?`
  }
  const ran = card.steps.filter(s => s.status === 'done' && s.tool !== THEN_TOOL).map(s => s.summary)
  const then = card.steps.filter(s => s.status === 'done' && s.tool === THEN_TOOL).map(s => String(s.args.what ?? s.summary))
  return [
    `The office said yes to "${card.title}"${ran.length ? `: ${ran.join('; ')}` : ''}.`,
    then.length ? `They also said yes to what follows, which can be prepared now those are done — record these as steps on the job's card, ready to check: ${then.join('; ')}.` : '',
    `What's next on the job?`,
  ].filter(Boolean).join(' ')
}

/**
 * What's next on a job once a card on it is done or cleared (§26): the job is
 * looked at straight away — the full look, so the then-steps the owner said
 * yes to are prepared and nothing is taken as finished just because a card
 * was. The app (after Do and Clear) and the voice connector both use it.
 * Returns the job's card as it now stands, or null with job plans off.
 */
export async function nextAfterCard(db: SupabaseClient, tenantId: string, card: Pick<ActionCard, 'title' | 'steps' | 'job_id'>, how: 'done' | 'cleared', opts: { reason?: string | null; client?: Pick<Anthropic, 'beta'>; at?: Date } = {}) {
  if (!card.job_id) return null
  return planNow(db, tenantId, card.job_id, { did: afterCardText(card, how, opts.reason), size: 'big', client: opts.client, at: opts.at })
}

/**
 * The job's card redone at the owner's word (Tell IRC, Re-suggest, redo by
 * voice — lib/actions/propose.ts): the planner looks at the job afresh with
 * what they said, which overrules its own view; with step, only that step is
 * replaced. Takes whatever was waiting to be planned on the job. Returns the
 * plan's result (error set when it couldn't).
 */
export async function redoJobCard(db: SupabaseClient, tenantId: string, jobId: string, opts: { said?: string; step?: { id: string; summary: string } | null; client?: Pick<Anthropic, 'beta'>; at?: Date } = {}): Promise<PlanResult> {
  const at = opts.at ?? new Date()
  const { data: taken } = await db.from('job_plan_signals').delete().eq('tenant_id', tenantId).eq('job_id', jobId).select('signals')
  const signals: Signal[] = ((taken as { signals: Signal[] | null }[] | null) ?? []).flatMap(r => r.signals ?? [])
  const said = opts.said?.trim()
  if (said) signals.push({ at: at.toISOString(), kind: 'told', text: said.slice(0, 600) })
  return planJob(db, tenantId, jobId, { client: opts.client, at, signals, size: 'big', told: said ? { said, step: opts.step ?? null } : undefined })
}

/** The minute cron: plans the jobs that are ready, within the time it's given. Never throws */
export async function runJobPlans({ db = mailDb(), budgetMs = 60_000, client, at }: { db?: SupabaseClient; budgetMs?: number; client?: Pick<Anthropic, 'beta'>; at?: Date } = {}): Promise<PlanResult[]> {
  const started = Date.now()
  const out: PlanResult[] = []
  try {
    const tenants = await plansTenants(db)
    if (!tenants.length || (!client && !process.env.ANTHROPIC_API_KEY)) return out
    const when = at ?? new Date()
    const capped = new Set<string>()
    for (const t of tenants) {
      if (await callsToday(db, t, when) >= (await planSettings(db, t)).dailyLimit) capped.add(t)
    }
    const open = tenants.filter(t => !capped.has(t))
    if (!open.length) return out
    const timeLeft = () => Date.now() - started < budgetMs

    // Something happened, and the job has gone quiet
    const { data } = await db.from('job_plan_signals').select('job_id, tenant_id, first_at, last_at, signals')
      .in('tenant_id', open).order('last_at', { ascending: true }).limit(50)
    const rows = (data as SignalRow[] | null) ?? []
    const signalled = new Set(rows.map(r => r.job_id))
    const { data: seen } = rows.length ? await db.from('job_presence').select('job_id, seen_at').in('job_id', rows.map(r => r.job_id)) : { data: [] }
    const lastSeen = new Map<string, string>()
    for (const s of (seen as { job_id: string; seen_at: string }[] | null) ?? []) {
      if (!lastSeen.has(s.job_id) || s.seen_at > lastSeen.get(s.job_id)!) lastSeen.set(s.job_id, s.seen_at)
    }
    for (const row of rows) {
      if (!timeLeft()) return out
      if (!readyToPlan(row, lastSeen.get(row.job_id) ?? null, when)) continue
      // Taken as it was seen: a change since leaves it for next time
      const { data: taken } = await db.from('job_plan_signals').delete()
        .eq('job_id', row.job_id).eq('last_at', row.last_at).select('job_id')
      if (!((taken as unknown[] | null) ?? []).length) continue
      out.push(await lookAtJob(db, row.tenant_id, row.job_id, { client, at: when, signals: row.signals ?? [] }))
    }

    // Time to look again
    const { data: due } = await db.from('jobs').select('id, tenant_id, plan_due_at, plan, phase')
      .in('tenant_id', open).lte('plan_due_at', when.toISOString()).order('plan_due_at', { ascending: true }).limit(20)
    for (const job of (due as { id: string; tenant_id: string; plan_due_at: string; phase: string | null; plan: JobPlan | null }[] | null) ?? []) {
      if (!timeLeft()) break
      if (signalled.has(job.id)) continue
      const { data: claimed } = await db.from('jobs').update({ plan_due_at: null })
        .eq('id', job.id).eq('plan_due_at', job.plan_due_at).select('id')
      if (!((claimed as unknown[] | null) ?? []).length) continue
      // Finished or closed: nothing to look for until something comes in
      if (isDonePhase(job.phase)) continue
      // Someone's day has passed with nothing heard: it's our move now, so the full look, never "nothing changed".
      // The same for a job the owner had left: it's raised again if it still can't move on
      const late = overdue(job.plan, when)
      const text = late.length ? `Nothing from ${late.map(w => `${w.who} (${w.what}, due ${w.by.slice(0, 10)})`).join('; ')}: our move now`
        : job.plan?.turn === 'parked' ? 'It was left for now; that time is up. Is it still stopping the job?'
        : job.plan ? job.plan.next_look_why || 'the look the last plan asked for' : 'its first plan'
      const full = late.length > 0 || job.plan?.turn === 'parked'
      out.push(await lookAtJob(db, job.tenant_id, job.id, { client, at: when, signals: [{ at: job.plan_due_at, kind: late.length ? 'overdue' : 'look', text }], size: full ? 'big' : undefined }).catch(async err => {
        // Its date was taken above: put one back, or it's never looked at again
        await db.from('jobs').update({ plan_due_at: new Date(when.getTime() + 3_600_000).toISOString() }).eq('id', job.id).is('plan_due_at', null)
        throw err
      }))
    }
  } catch (err) {
    console.error('[job-plan] run failed:', err)
  }
  return out
}

/** The job a conversation is on, if any */
async function threadJob(db: SupabaseClient, tenantId: string, threadId: string): Promise<{ jobId: string; text: string } | null> {
  const { data } = await db.from('communications').select('job_id, contact_name, subject')
    .eq('tenant_id', tenantId).eq('thread_id', threadId).not('job_id', 'is', null)
    .order('created_at', { ascending: false }).limit(1)
  const row = ((data as { job_id: string; contact_name: string | null; subject: string | null }[] | null) ?? [])[0]
  return row ? { jobId: row.job_id, text: [row.contact_name, row.subject].filter(Boolean).join(': ') } : null
}

/** What a due wait, check, promise or visit was about, for the plan */
function dueText(card: ActionCard): string {
  const w = card.follow_up?.waiting
  if (w) return `Waiting on ${w.name} for ${w.asked} since ${w.sent_at.slice(0, 10)} — the chase is due`
  if (card.follow_up?.promise) return `The office promised: "${card.follow_up.note}" — due now`
  if (card.follow_up?.kind === 'watch') return `IRC's check is due: ${card.follow_up.note}${card.follow_up.watch?.why ? ` (${card.follow_up.watch.why})` : ''}`
  if (card.source === 'appointment') return `${card.title} — the appointment has finished`
  return card.title
}

/**
 * With job plans on, a card about a job isn't made by itself: an email on a
 * job, or a wait, check, promise or visit check-in on it coming due, goes to
 * the job's plan instead, and the card is closed ("In the job plan"). Emails
 * not on a job (new orders, admin), the office's own to-dos and reminders,
 * and conversations a person starred are still made as cards. Returns whether
 * it went to the plan. Never throws.
 */
export async function handToPlan(db: SupabaseClient, card: ActionCard): Promise<boolean> {
  try {
    if (card.starred_by || !(await plansOn(db, card.tenant_id))) return false
    let jobId = card.job_id
    let kind = 'due'
    let text = ''
    let folded = false
    if (card.source === 'email') {
      const on = card.source_ref ? await threadJob(db, card.tenant_id, card.source_ref) : null
      if (!on) return false
      jobId = on.jobId
      kind = 'email_in'
      text = on.text
    } else if (card.source === 'followup' && ['waiting_on', 'watch'].includes(card.follow_up?.kind ?? '') || (card.source === 'followup' && card.follow_up?.promise) || card.source === 'appointment') {
      if (!jobId) return false
      text = dueText(card)
    } else if (card.source === 'followup' && jobId && (!card.follow_up?.kind || card.follow_up.kind === 'todo')) {
      // The office's own to-do or reminder: taken into the job's card, in context with the rest. It stays
      // open (shown on that card) until the plan works it in, finds it done or no longer needed, or the office clears it
      kind = 'todo'
      text = `The office's own ${card.follow_up?.kind === 'todo' ? 'to-do' : 'reminder'}: ${card.title}${card.follow_up?.note && card.follow_up.note !== card.title ? ` — ${card.follow_up.note}` : ''}`
      folded = true
    } else {
      return false
    }
    const { data: job } = await db.from('jobs').select('id, insurer').eq('id', jobId!).maybeSingle()
    if (!job || isFieldAppJob(job as { insurer: string | null })) return false

    // The email itself is already a signal (the database marked it as it landed); the rest are said here
    const { data: marked } = await db.from('job_plan_signals').select('job_id').eq('job_id', jobId!).maybeSingle()
    if (kind !== 'email_in' || !marked) {
      await db.rpc('add_job_plan_signal', { p_job: jobId, p_tenant: card.tenant_id, p_kind: kind, p_text: text.slice(0, 200) })
    }
    if (folded) {
      await db.from('action_queue').update({
        status: 'pending', follow_up: { ...card.follow_up, in_job_card: true }, error_log: null, updated_at: new Date().toISOString(),
      }).eq('id', card.id)
      return true
    }
    await db.from('action_queue').update({
      status: 'no_action', outcome: 'In the job plan', job_id: jobId, error_log: null, updated_at: new Date().toISOString(),
    }).eq('id', card.id)
    return true
  } catch (err) {
    console.error(`[job-plan] hand-off of ${card.id} failed:`, err)
    return false
  }
}

/** For the morning review: open jobs with no plan get one (spread over the day by the daily cap) */
export async function queueFirstPlans(db: SupabaseClient, jobIds: string[], at = new Date()): Promise<number> {
  if (!jobIds.length) return 0
  const { data } = await db.from('jobs').update({ plan_due_at: at.toISOString() })
    .in('id', jobIds).is('planned_at', null).is('plan_due_at', null).select('id')
  return ((data as unknown[] | null) ?? []).length
}

/** First plans started a morning for open jobs that never had one, so forgotten jobs surface a few at a time */
export const FIRST_PLANS_A_DAY = 5

/**
 * The morning's check that no open job is without a next move (moves.ts): each
 * has a day it's next looked at, or is parked where its phase lets it sit. The
 * ones that don't are looked at now; ones never planned, a few a morning
 * (longest there first) — but not those only waiting on a decision or a
 * signature, which need nothing. No AI here. Never throws
 */
export async function checkNextMoves(db: SupabaseClient, tenantId: string, at = new Date()): Promise<{ lost: number; first: number }> {
  try {
    const { data } = await db.from('jobs').select('id, plan, phase, phase_step, phase_since, insurer, override_stage').eq('tenant_id', tenantId)
      .is('plan_due_at', null).neq('phase', 'closed').limit(1000)
    const jobs = ((data as { id: string; plan: JobPlan | null; phase: string | null; phase_step: string | null; phase_since: string | null; insurer: string | null; override_stage: string | null }[] | null) ?? [])
      .filter(j => !isDonePhase(j.phase) && !isFieldAppJob(j) && j.override_stage !== 'on_hold')
    const sits = (j: { phase: string | null; phase_step: string | null }) => !!parkedPhase(j.phase, j.phase_step)
    const lost = jobs.filter(j => j.plan && !(j.plan.turn === 'parked' && sits(j))).map(j => j.id)
    const first = jobs.filter(j => !j.plan && !sits(j))
      .sort((a, b) => (a.phase_since ?? '').localeCompare(b.phase_since ?? '')).slice(0, FIRST_PLANS_A_DAY).map(j => j.id)
    const ids = [...lost, ...first]
    if (ids.length) await db.from('jobs').update({ plan_due_at: at.toISOString() }).in('id', ids).is('plan_due_at', null)
    return { lost: lost.length, first: first.length }
  } catch (err) {
    const { logError } = await import('@/lib/health/errors')
    await logError('next-moves', err, { tenantId })
    return { lost: 0, first: 0 }
  }
}
