import type { SupabaseClient } from '@supabase/supabase-js'
import { CARD_COLUMNS, isWatching, type ActionCard } from '@/lib/actions/cards'
import { spokenDue } from '@/lib/actions/followups'
import type { Health, JobPlan } from './plan'

// The briefing (tech spec §26): everything on the list in the order things
// break. The job with the soonest thing to break comes first, with all that
// job's cards while you're on it; then the next job. A card not on a job (an
// insurer's new order, an admin email) stands on its own in the same order,
// so an urgent admin email isn't stuck behind quiet jobs.

const HOUR = 3_600_000
const DAY = 24 * HOUR

type Card = ActionCard & { breaks_at: string | null }

export type BriefingCard = {
  card_id: string
  title: string
  brief: string | null
  breaks_at: string
  breaks_said: string
  /** desk: work only the owner does; pay: a bill; decide: say yes to what goes out */
  lane: 'decide' | 'desk' | 'pay'
  from_plan: boolean
  /** A job card IRC is still watching (§24.13): only what's going on, the owner says what to do */
  watching: boolean
  steps: { step_id: string; summary: string; done: boolean }[]
}

export type BriefingGroup = {
  job_id: string | null
  job_number: string | null
  address: string | null
  summary: string | null
  health: Health | null
  ball_with: string | null
  breaks_at: string
  cards: BriefingCard[]
}

export type Briefing = { groups: BriefingGroup[]; more_groups: number; cards: number }

/**
 * When a card breaks: as the plan said; otherwise from what it is — a failed
 * step or an urgent card now, a low one in a week, the rest in three days
 * (from when it came onto the list).
 */
export function breaksAt(card: Pick<Card, 'breaks_at' | 'status' | 'priority' | 'updated_at' | 'created_at'>, at: Date): Date {
  if (card.breaks_at) return new Date(card.breaks_at)
  if (card.status === 'failed') return at
  const since = Date.parse(card.created_at || card.updated_at) || at.getTime()
  const p = card.priority ?? 50
  return new Date(p >= 90 ? Math.min(at.getTime(), since + 4 * HOUR) : since + (p <= 20 ? 7 : 3) * DAY)
}

const laneOf = (c: ActionCard): BriefingCard['lane'] => (c.category === 'attend_submit' ? 'desk' : c.category === 'invoice' ? 'pay' : 'decide')

export function groupBriefing(cards: Card[], jobs: Map<string, { job_number: string; property_address: string | null; plan: JobPlan | null }>, at: Date, stages: Map<string, string> = new Map()): BriefingGroup[] {
  const groups = new Map<string, BriefingGroup>()
  for (const c of cards) {
    const when = breaksAt(c, at)
    const watching = isWatching(c, c.situation?.type ? stages.get(c.situation.type) ?? 'watch' : null)
    const card: BriefingCard = {
      card_id: c.id,
      title: watching ? c.situation?.line || c.title : c.title,
      brief: watching ? null : c.description,
      watching,
      breaks_at: when.toISOString(),
      breaks_said: when.getTime() <= at.getTime() ? 'now' : spokenDue(when.toISOString()),
      lane: laneOf(c),
      from_plan: c.source === 'plan',
      steps: watching ? [] : c.steps.map(s => ({ step_id: s.id, summary: s.summary, done: !!s.ran_at })),
    }
    const key = c.job_id ?? `card:${c.id}`
    let g = groups.get(key)
    if (!g) {
      const job = c.job_id ? jobs.get(c.job_id) : undefined
      g = {
        job_id: c.job_id,
        job_number: job?.job_number ?? null,
        address: job?.property_address ?? null,
        summary: job?.plan?.summary ?? null,
        health: job?.plan?.health ?? null,
        ball_with: job?.plan?.ball_with ?? null,
        breaks_at: card.breaks_at,
        cards: [],
      }
      groups.set(key, g)
    }
    g.cards.push(card)
    if (card.breaks_at < g.breaks_at) g.breaks_at = card.breaks_at
  }
  const list = [...groups.values()]
  for (const g of list) g.cards.sort((a, b) => a.breaks_at.localeCompare(b.breaks_at))
  return list.sort((a, b) => a.breaks_at.localeCompare(b.breaks_at))
}

/** The briefing for a company: the first `limit` jobs (or lone cards), soonest to break first */
export async function buildBriefing(db: SupabaseClient, tenantId: string, { limit = 5, at = new Date() }: { limit?: number; at?: Date } = {}): Promise<Briefing> {
  const { data } = await db.from('action_queue').select(`${CARD_COLUMNS}, breaks_at`)
    .eq('tenant_id', tenantId).in('status', ['pending', 'failed']).limit(500)
  const cards = (data as Card[] | null) ?? []
  const jobIds = [...new Set(cards.map(c => c.job_id).filter((id): id is string => !!id))]
  const { data: jobRows } = jobIds.length
    ? await db.from('jobs').select('id, job_number, property_address, plan').eq('tenant_id', tenantId).in('id', jobIds)
    : { data: [] }
  const { data: stageRows } = cards.some(c => c.source === 'plan' && c.situation?.type)
    ? await db.from('card_stages').select('situation_type, stage').eq('tenant_id', tenantId)
    : { data: [] }
  const stages = new Map(((stageRows as { situation_type: string; stage: string }[] | null) ?? []).map(r => [r.situation_type, r.stage]))
  const jobs = new Map(((jobRows as { id: string; job_number: string; property_address: string | null; plan: JobPlan | null }[] | null) ?? []).map(j => [j.id, j]))
  const groups = groupBriefing(cards, jobs, at, stages)
  return { groups: groups.slice(0, limit), more_groups: Math.max(0, groups.length - limit), cards: cards.length }
}
