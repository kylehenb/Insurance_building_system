import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database, Json } from '@/lib/supabase/database.types'
import { createServiceClient } from '@/lib/supabase/server'
import { permissionAction, type PermissionKey } from '@/lib/permissions/catalogue'
import { loadUserPermissions } from '@/lib/permissions/resolve'
import { OPERATIONS, type OperationKey, type OperationPayload } from '@/lib/approvals/operations'
import { later } from '@/lib/background'

// The who-did-what log (Settings → Activity). Every action that has a
// permission — sends, lodging, stage and excess changes, voice tool calls —
// and every approval request and decision is written here once it has
// happened: who, how (app / voice / run on approval), on which job, and what
// came of it. Recording never fails the action it records.
//
// It is also the learning module's record of what the office does
// (docs/self-improving-office-plan.md, Phase 0). Beside the readable summary,
// an entry can say in a fixed form what was done (event — named after the
// matching connector tool where there is one, so the same action by hand, by
// voice or from a card reads the same), its details (facts) and what set it
// off (trigger: a card or an email).

type Service = SupabaseClient<Database>

export type ActivityVia = 'app' | 'voice' | 'approval' | 'system'
export type ActivityOutcome = 'done' | 'failed' | 'requested' | 'rejected' | 'cancelled'

/** What set an action off: a card's step (ref = the card's id) or an email (ref = the communication replied to) */
export interface ActivityTrigger {
  kind: 'card' | 'email'
  ref: string
}

/** Details kept as data: short values only, so the log stays small (long text is cut, nesting kept shallow) */
export type ActivityFacts = Record<string, unknown>

const FACT_TEXT = 300
const FACT_KEYS = 30
const FACT_LIST = 20

/** Facts made safe to store: strings cut short, lists and objects kept small, functions and undefined dropped */
export function compactFacts(facts: ActivityFacts | null | undefined, depth = 0): Json | null {
  if (!facts || typeof facts !== 'object') return null
  const out: Record<string, Json> = {}
  for (const [k, v] of Object.entries(facts).slice(0, FACT_KEYS)) {
    const c = compactValue(v, depth)
    if (c !== undefined) out[k] = c
  }
  return Object.keys(out).length ? out : null
}

function compactValue(v: unknown, depth: number): Json | undefined {
  if (v === null) return null
  if (typeof v === 'string') return v.length > FACT_TEXT ? `${v.slice(0, FACT_TEXT).trimEnd()}…` : v
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'boolean') return v
  if (depth >= 2) return undefined
  if (Array.isArray(v)) return v.slice(0, FACT_LIST).map(x => compactValue(x, depth + 1)).filter((x): x is Json => x !== undefined)
  if (typeof v === 'object') return compactFacts(v as ActivityFacts, depth + 1) ?? undefined
  return undefined
}

export interface ActivityEntry {
  tenantId: string
  /** Who it was done as */
  userId: string | null
  /** Permission key, or approval.decide */
  action: string
  summary: string
  jobId?: string | null
  via: ActivityVia
  outcome?: ActivityOutcome
  detail?: string | null
  voiceKeyId?: string | null
  approvalId?: string | null
  approvedBy?: string | null
  /** What was done, in a fixed form: the matching connector tool's name, or a system event's key */
  event?: string | null
  /** Its details as data */
  facts?: ActivityFacts | null
  /** What set it off */
  trigger?: ActivityTrigger | null
  service?: Service
}

const clip = (s: string | null | undefined, n: number) => (s && s.length > n ? `${s.slice(0, n).trimEnd()}…` : s ?? null)

export async function recordActivity(entry: ActivityEntry): Promise<void> {
  try {
    const service = entry.service ?? createServiceClient()
    const row = {
      tenant_id: entry.tenantId,
      user_id: entry.userId,
      action: entry.action,
      summary: clip(entry.summary, 500) ?? '',
      job_id: entry.jobId ?? null,
      via: entry.via,
      outcome: entry.outcome ?? 'done',
      detail: clip(entry.detail, 2000),
      voice_key_id: entry.voiceKeyId ?? null,
      approval_id: entry.approvalId ?? null,
      approved_by: entry.approvedBy ?? null,
    }
    const structured = {
      ...(entry.event ? { event: clip(entry.event, 80) } : {}),
      ...(entry.facts ? { facts: compactFacts(entry.facts) } : {}),
      ...(entry.trigger?.ref ? { trigger_kind: entry.trigger.kind, trigger_ref: clip(entry.trigger.ref, 200) } : {}),
    }
    let { error } = await service.from('activity_log').insert({ ...row, ...structured })
    // The structured columns come in a migration (20261209_activity_facts.sql): until
    // it's applied, the entry is still recorded without them rather than lost
    if (error && Object.keys(structured).length && isMissingColumn(error)) {
      console.error('[activity] structured columns missing — recorded without them:', error.message)
      ;({ error } = await service.from('activity_log').insert(row))
    }
    if (error) throw error
    // Something the office did on a job by hand or by voice: learned from, and the job's cards compare themselves with it (§24.10)
    if (entry.event && entry.jobId && entry.userId && (entry.via === 'app' || entry.via === 'voice') && entry.trigger?.kind !== 'card' && (entry.outcome ?? 'done') === 'done') {
      const at = new Date()
      later('learning-observe', async () => (await import('@/lib/learning/observed')).observeAction(service as unknown as SupabaseClient, {
        tenantId: entry.tenantId, userId: entry.userId ?? null, jobId: entry.jobId ?? null, event: entry.event ?? null, via: entry.via,
        outcome: entry.outcome ?? 'done', summary: entry.summary, facts: entry.facts ?? null, trigger: entry.trigger ?? null, at,
      }), { tenantId: entry.tenantId })
    }
  } catch (err) {
    console.error(`[activity] couldn't record ${entry.action}:`, err)
  }
}

/** Postgres "undefined column" or PostgREST "column not in the schema cache" */
function isMissingColumn(error: { code?: string; message?: string }): boolean {
  return error.code === '42703' || error.code === 'PGRST204' || /column .* (does not exist|schema cache)/i.test(error.message ?? '')
}

/** Kinds of thing that happen on a job by itself (via 'system', no user) */
export const SYSTEM_EVENTS = {
  'job.phase': 'Job phase changed',
  'invoice.paid': 'Invoice paid',
  'schedule.auto': 'Put on the schedule from your email',
  'bill.received': 'Trade invoice received',
  'bill.auto_approved': 'Trade invoice approved by itself',
} as const
export type SystemEvent = keyof typeof SYSTEM_EVENTS

/**
 * Records something that happened on a job by itself — no one did it — so the
 * job's ledger (its Comms feed, lib/communications/ledger.ts) shows it. Never
 * fails what it records.
 */
export async function recordSystemEvent(entry: { tenantId: string; jobId: string; event: SystemEvent; summary: string; detail?: string | null; facts?: ActivityFacts | null; service?: Service }): Promise<void> {
  await recordActivity({ tenantId: entry.tenantId, userId: null, action: entry.event, event: entry.event, facts: entry.facts, summary: entry.summary, jobId: entry.jobId, via: 'system', detail: entry.detail, service: entry.service })
}

/** Records an app action, described the same way an approval request would be. */
export async function recordOperation<K extends OperationKey>(params: {
  tenantId: string
  userId: string | null | undefined
  action: PermissionKey
  operation: K
  payload: OperationPayload<K>
  detail?: string | null
  /** The matching connector tool's name (send_for_signature…), so this reads the same as by voice or from a card */
  event?: string | null
  facts?: ActivityFacts | null
  trigger?: ActivityTrigger | null
  service?: Service
}): Promise<void> {
  let service: Service
  try {
    service = params.service ?? createServiceClient()
  } catch (err) {
    console.error(`[activity] couldn't record ${params.action}:`, err)
    return
  }
  let summary = permissionAction(params.action)?.label ?? params.action
  let jobId: string | null = null
  try {
    const described = await (OPERATIONS[params.operation].describe as (p: unknown, c: object) => Promise<{ summary: string; jobId: string | null }>)(
      params.payload, { service, tenantId: params.tenantId, requesterId: params.userId ?? null },
    )
    summary = described.summary
    jobId = described.jobId
  } catch (err) {
    console.error(`[activity] couldn't describe ${params.operation}:`, err)
  }
  await recordActivity({
    tenantId: params.tenantId, userId: params.userId ?? null, action: params.action, summary, jobId, via: 'app', detail: params.detail,
    event: params.event, facts: params.facts, trigger: params.trigger, service,
  })
}

export interface ActivityView {
  id: string
  createdAt: string
  user: { id: string | null; name: string | null }
  action: string
  actionLabel: string
  summary: string
  via: ActivityVia
  outcome: ActivityOutcome
  detail: string | null
  job: { id: string; number: string | null } | null
  approvedBy: string | null
  voiceKeyLabel: string | null
}

/**
 * Recent activity. Someone allowed to manage users sees everyone's; anyone
 * else sees only their own (userId is then ignored).
 */
export async function listActivity(
  tenantId: string,
  viewerId: string,
  options: { userId?: string; jobId?: string; days?: number; limit?: number } = {},
  service: Service = createServiceClient(),
): Promise<{ entries: ActivityView[]; seesEveryone: boolean }> {
  const viewer = await loadUserPermissions(tenantId, viewerId, service)
  const seesEveryone = viewer.levels['users.manage'] === 'allowed'
  const userId = seesEveryone ? options.userId : viewerId
  const days = Math.min(Math.max(options.days ?? 7, 1), 90)

  let q = service.from('activity_log').select('*').eq('tenant_id', tenantId)
    .gte('created_at', new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString())
  if (userId) q = q.eq('user_id', userId)
  if (options.jobId) q = q.eq('job_id', options.jobId)
  const { data, error } = await q.order('created_at', { ascending: false }).limit(Math.min(options.limit ?? 100, 500))
  if (error) throw error
  const rows = data ?? []

  const userIds = [...new Set(rows.flatMap(r => [r.user_id, r.approved_by]).filter((id): id is string => !!id))]
  const jobIds = [...new Set(rows.map(r => r.job_id).filter((id): id is string => !!id))]
  const keyIds = [...new Set(rows.map(r => r.voice_key_id).filter((id): id is string => !!id))]
  const [{ data: users }, { data: jobs }, { data: keys }] = await Promise.all([
    userIds.length ? service.from('users').select('id, name').eq('tenant_id', tenantId).in('id', userIds) : Promise.resolve({ data: [] as { id: string; name: string }[] }),
    jobIds.length ? service.from('jobs').select('id, job_number').eq('tenant_id', tenantId).in('id', jobIds) : Promise.resolve({ data: [] as { id: string; job_number: string }[] }),
    keyIds.length ? service.from('voice_keys').select('id, label').eq('tenant_id', tenantId).in('id', keyIds) : Promise.resolve({ data: [] as { id: string; label: string }[] }),
  ])
  const names = new Map((users ?? []).map(u => [u.id, u.name]))
  const jobNumbers = new Map((jobs ?? []).map(j => [j.id, j.job_number]))
  const keyLabels = new Map((keys ?? []).map(k => [k.id, k.label]))

  return {
    seesEveryone,
    entries: rows.map(r => ({
      id: r.id,
      createdAt: r.created_at,
      user: { id: r.user_id, name: r.user_id ? names.get(r.user_id) ?? null : null },
      action: r.action,
      actionLabel: r.action === 'approval.decide' ? 'Decide an approval' : r.action === 'job.milestone' ? 'Job milestone' : SYSTEM_EVENTS[r.action as SystemEvent] ?? permissionAction(r.action)?.label ?? r.action,
      summary: r.summary,
      via: r.via as ActivityVia,
      outcome: r.outcome as ActivityOutcome,
      detail: r.detail,
      job: r.job_id ? { id: r.job_id, number: jobNumbers.get(r.job_id) ?? null } : null,
      approvedBy: r.approved_by ? names.get(r.approved_by) ?? null : null,
      voiceKeyLabel: r.voice_key_id ? keyLabels.get(r.voice_key_id) ?? null : null,
    })),
  }
}

/**
 * Records a voice tool call (or the in-app assistant's, via 'app') that
 * changed or sent something. The summary is
 * what the tool told Claude it did; the job comes from the same lookups the
 * approval queue uses, or the job number it was given.
 */
export async function recordVoiceCall(params: {
  tenantId: string
  userId: string
  action: PermissionKey
  tool: { name: string; title: string }
  args: Record<string, unknown>
  resultText: string
  outcome: 'done' | 'failed'
  via?: 'voice' | 'app'
  voiceKeyId?: string
  /** A card's step (the card), or nothing when asked for directly */
  trigger?: ActivityTrigger | null
  /** What the owner said that led to it (owner_said), kept with the facts */
  ownerSaid?: string
  service: Service
}): Promise<void> {
  const { service, tenantId } = params
  let jobId: string | null = null
  try {
    jobId = (await OPERATIONS['voice.tool'].describe({ tool: params.tool.name, args: params.args }, { service, tenantId, requesterId: params.userId })).jobId
    if (!jobId && typeof params.args.job_number === 'string') {
      const { data } = await service.from('jobs').select('id').eq('tenant_id', tenantId).ilike('job_number', params.args.job_number.trim()).maybeSingle()
      jobId = data?.id ?? null
    }
  } catch (err) {
    console.error(`[activity] couldn't find the job for ${params.tool.name}:`, err)
  }
  const firstLine = params.resultText.split('\n')[0].trim()
  await recordActivity({
    tenantId, userId: params.userId, action: params.action, via: params.via ?? 'voice', outcome: params.outcome, jobId,
    summary: `${params.tool.title}: ${firstLine}`, detail: params.resultText, voiceKeyId: params.voiceKeyId,
    event: params.tool.name, facts: params.ownerSaid ? { ...params.args, owner_said: params.ownerSaid } : params.args, trigger: params.trigger, service,
  })
}
