import type { SupabaseClient } from '@supabase/supabase-js'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import type { BillReading } from './read'
import type { MatchCandidate } from './types'

// Which trade, job and work order an incoming invoice belongs to.
//   1. The trade: by ABN, then the sender's email, then their email domain,
//      then the business name.
//   2. The job and work order: a work order or job number quoted on it →
//      the job the email's thread is already on → the site address → the
//      trade's only open work order.
// When two or more fit equally it's left for the owner to pick, with the
// candidates shown ("Needs matching"). Midcity's jobs are another business
// and are never matched (lib/jobs/field-app.ts).

export interface MatchTrade {
  id: string
  business_name: string | null
  entity_name: string | null
  abn: string | null
  contact_email: string | null
  accounts_email?: string | null
}

export interface MatchWorkOrder {
  id: string
  job_id: string
  trade_id: string | null
  trade_name: string | null
  work_order_ref: string | null
  status: string | null
  work_type: string | null
}

export interface MatchJob {
  id: string
  job_number: string | null
  property_address: string | null
  claim_number: string | null
  insurer: string | null
  current_stage: string | null
}

export interface MatchInput {
  reading: Pick<BillReading, 'abn' | 'supplier_name' | 'references' | 'site_address' | 'kind'>
  fromEmail: string | null
  /** The job the email's thread is already linked to */
  threadJobId: string | null
  /** Extra text to look for references in (subject, body) */
  text: string
}

export interface MatchResult {
  tradeId: string | null
  jobId: string | null
  workOrderId: string | null
  /** How it was matched: 'work_order_ref' | 'job_ref' | 'thread' | 'address' | 'only_work_order' | null */
  source: string | null
  candidates: MatchCandidate[]
}

// Free mail domains say nothing about which trade sent it
const FREE_DOMAINS = new Set(['gmail.com', 'outlook.com', 'hotmail.com', 'live.com', 'live.com.au', 'yahoo.com', 'yahoo.com.au', 'bigpond.com', 'bigpond.net.au', 'icloud.com', 'me.com', 'iinet.net.au', 'optusnet.com.au', 'westnet.com.au', 'tpg.com.au', 'outlook.com.au', 'hotmail.com.au', 'protonmail.com'])

const lower = (s: string | null | undefined) => (s ?? '').trim().toLowerCase()
const domainOf = (email: string) => lower(email).split('@')[1] ?? ''
const emailsOf = (value: string | null | undefined) => lower(value).split(/[,;\s]+/).filter(e => e.includes('@'))

const NAME_NOISE = new Set(['pty', 'ltd', 'the', 'and', 'trust', 'trustee', 'for', 'group', 'services', 'service', 'australia', 'wa', 'co', 'company'])
const nameWords = (s: string | null | undefined) => new Set(lower(s).split(/[^a-z0-9]+/).filter(w => w.length > 2 && !NAME_NOISE.has(w)))

/** The trade that sent it, or null (a supplier, or someone unknown) */
export function findTrade(trades: MatchTrade[], reading: MatchInput['reading'], fromEmail: string | null): MatchTrade | null {
  const abn = (reading.abn ?? '').replace(/\D/g, '')
  if (abn.length === 11) {
    const byAbn = trades.filter(t => (t.abn ?? '').replace(/\D/g, '') === abn)
    if (byAbn.length === 1) return byAbn[0]
  }
  const from = lower(fromEmail)
  if (from) {
    const byEmail = trades.filter(t => [...emailsOf(t.contact_email), ...emailsOf(t.accounts_email)].includes(from))
    if (byEmail.length === 1) return byEmail[0]
    const domain = domainOf(from)
    if (domain && !FREE_DOMAINS.has(domain)) {
      // Not the accounts email's domain: it can be a bookkeeper's, who does other trades' invoices too
      const byDomain = trades.filter(t => emailsOf(t.contact_email).some(e => domainOf(e) === domain))
      if (byDomain.length === 1) return byDomain[0]
    }
  }
  const words = nameWords(reading.supplier_name)
  if (words.size) {
    const byName = trades.filter(t => {
      const tw = new Set([...nameWords(t.business_name), ...nameWords(t.entity_name)])
      if (!tw.size) return false
      const shared = [...words].filter(w => tw.has(w)).length
      return shared > 0 && shared >= Math.min(words.size, tw.size)
    })
    if (byName.length === 1) return byName[0]
  }
  return null
}

/** Work order and job numbers in text: WO-IRC1234-5, IRC1234 */
export function findReferences(texts: string[]): { workOrderRefs: string[]; jobNumbers: string[] } {
  const all = texts.join('\n')
  const workOrderRefs = [...new Set([...all.matchAll(/\bWO-?\s?([A-Z]{2,5}\d{3,6})-(\d{1,3})\b/gi)].map(m => `WO-${m[1].toUpperCase()}-${Number(m[2])}`))]
  const jobNumbers = [...new Set([...all.matchAll(/\b([A-Z]{2,5})[\s-]?(\d{3,6})\b/g)].filter(m => m[1] === 'IRC').map(m => `${m[1]}${m[2]}`))]
  return { workOrderRefs, jobNumbers }
}

/** A street address reduced to what tells two apart: number and street words */
function addressKey(address: string | null | undefined): { number: string | null; words: Set<string> } {
  const a = lower(address).replace(/\b(western australia|wa|australia)\b/g, ' ')
  const number = a.match(/\b(\d+[a-z]?)(?:\s*\/\s*\d+[a-z]?)?\b/)?.[0]?.replace(/\s/g, '') ?? null
  const STREET_NOISE = new Set(['street', 'st', 'road', 'rd', 'avenue', 'ave', 'drive', 'dr', 'way', 'place', 'pl', 'court', 'ct', 'crescent', 'cres', 'parade', 'pde', 'lane', 'ln', 'boulevard', 'bvd', 'close', 'cl', 'terrace', 'tce', 'highway', 'hwy', 'circuit', 'cct', 'loop', 'grove', 'gr', 'unit'])
  const words = new Set(a.split(/[^a-z]+/).filter(w => w.length > 2 && !STREET_NOISE.has(w)))
  return { number, words }
}

export function sameAddress(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  const x = addressKey(a)
  const y = addressKey(b)
  if (!x.number || x.number !== y.number) return false
  const shared = [...x.words].filter(w => y.words.has(w)).length
  return shared >= Math.min(2, x.words.size, y.words.size) && shared > 0
}

const OPEN_STATUSES = new Set(['pending', 'engaged', 'works_complete'])

/** The matching rule, on records already loaded. Pure: exported for tests. */
export function pickMatch(input: MatchInput, data: { trades: MatchTrade[]; workOrders: MatchWorkOrder[]; jobs: MatchJob[] }): MatchResult {
  const jobs = new Map(data.jobs.filter(j => j.insurer !== FIELD_APP_INSURER && j.current_stage !== 'cancelled').map(j => [j.id, j]))
  const workOrders = data.workOrders.filter(w => jobs.has(w.job_id) && w.status !== 'cancelled')
  const trade = findTrade(data.trades, input.reading, input.fromEmail)
  const tradeWos = trade ? workOrders.filter(w => w.trade_id === trade.id) : []

  const candidate = (jobId: string, wo: MatchWorkOrder | null, reason: string): MatchCandidate => {
    const job = jobs.get(jobId)
    return { job_id: jobId, work_order_id: wo?.id ?? null, job_number: job?.job_number ?? null, address: job?.property_address ?? null, trade_name: wo?.trade_name ?? null, work_order_ref: wo?.work_order_ref ?? null, reason }
  }
  const result = (jobId: string | null, wo: MatchWorkOrder | null, source: string | null, candidates: MatchCandidate[] = []): MatchResult =>
    ({ tradeId: trade?.id ?? wo?.trade_id ?? null, jobId, workOrderId: wo?.id ?? null, source, candidates })

  // On a job: settle the work order — the trade's one on it, or ask
  const onJob = (jobId: string, source: string): MatchResult => {
    const here = tradeWos.filter(w => w.job_id === jobId)
    if (here.length === 1) return result(jobId, here[0], source)
    if (here.length > 1) {
      const open = here.filter(w => OPEN_STATUSES.has(w.status ?? ''))
      if (open.length === 1) return result(jobId, open[0], source)
      return { ...result(jobId, null, source), candidates: here.map(w => candidate(jobId, w, `${trade?.business_name ?? 'This trade'} has more than one work order on this job`)) }
    }
    // A supplier, or a trade with no work order here: the job, no work order
    return result(jobId, null, source)
  }

  const refs = findReferences([...input.reading.references, input.text])

  // 1. A work order number names the work order outright
  for (const ref of refs.workOrderRefs) {
    const wo = workOrders.find(w => lower(w.work_order_ref) === lower(ref))
    if (wo && (!trade || !wo.trade_id || wo.trade_id === trade.id)) return { ...result(wo.job_id, wo, 'work_order_ref'), tradeId: trade?.id ?? wo.trade_id }
  }
  // 2. A job number
  const jobByNumber = refs.jobNumbers.map(n => [...jobs.values()].find(j => lower(j.job_number) === lower(n))).filter((j): j is MatchJob => !!j)
  if (jobByNumber.length === 1) return onJob(jobByNumber[0].id, 'job_ref')
  // …or a claim number
  const claimJobs = [...jobs.values()].filter(j => j.claim_number && input.reading.references.some(r => lower(r).replace(/\s/g, '') === lower(j.claim_number).replace(/\s/g, '')))
  if (claimJobs.length === 1) return onJob(claimJobs[0].id, 'job_ref')

  // 3. The job the email's thread is on (a reply to the work order email)
  if (input.threadJobId && jobs.has(input.threadJobId)) return onJob(input.threadJobId, 'thread')

  // 4. The site address on the invoice
  if (input.reading.site_address) {
    const pool = trade ? [...new Set(tradeWos.map(w => w.job_id))].map(id => jobs.get(id)!).filter(Boolean) : [...jobs.values()]
    const byAddress = pool.filter(j => sameAddress(j.property_address, input.reading.site_address))
    if (byAddress.length === 1) return onJob(byAddress[0].id, 'address')
    if (byAddress.length > 1) {
      return result(null, null, null, byAddress.flatMap(j => {
        const wos = tradeWos.filter(w => w.job_id === j.id)
        return wos.length ? wos.map(w => candidate(j.id, w, 'Same site address')) : [candidate(j.id, null, 'Same site address')]
      }))
    }
  }

  // 5. The trade's only open work order
  if (trade) {
    const open = tradeWos.filter(w => OPEN_STATUSES.has(w.status ?? ''))
    if (open.length === 1) return result(open[0].job_id, open[0], 'only_work_order')
    const pool = open.length ? open : tradeWos
    return result(null, null, null, pool.slice(0, 12).map(w => candidate(w.job_id, w, open.length ? 'An open work order for this trade' : 'A work order for this trade')))
  }
  return result(null, null, null)
}

/** Loads what the rule needs and matches. Never throws: an unmatched bill is still saved. */
export async function matchBill(db: SupabaseClient, tenantId: string, input: MatchInput): Promise<MatchResult> {
  try {
    const [{ data: trades }, { data: workOrders }] = await Promise.all([
      db.from('trades').select('id, business_name, entity_name, abn, contact_email, accounts_email').eq('tenant_id', tenantId),
      db.from('work_orders').select('id, job_id, trade_id, trade_name, work_order_ref, status, work_type').eq('tenant_id', tenantId),
    ])
    const refs = findReferences([...input.reading.references, input.text])
    const jobIds = new Set((workOrders ?? []).map(w => w.job_id as string))
    if (input.threadJobId) jobIds.add(input.threadJobId)
    const { data: jobsByWo } = await db.from('jobs').select('id, job_number, property_address, claim_number, insurer, current_stage')
      .eq('tenant_id', tenantId).in('id', [...jobIds].slice(0, 1000))
    // Jobs with no work orders matter for suppliers (by job number or address)
    const { data: recentJobs } = await db.from('jobs').select('id, job_number, property_address, claim_number, insurer, current_stage')
      .eq('tenant_id', tenantId).order('created_at', { ascending: false }).limit(400)
    const { data: refJobs } = refs.jobNumbers.length
      ? await db.from('jobs').select('id, job_number, property_address, claim_number, insurer, current_stage').eq('tenant_id', tenantId).in('job_number', refs.jobNumbers)
      : { data: [] }
    const jobs = new Map<string, MatchJob>()
    for (const j of [...(jobsByWo ?? []), ...(recentJobs ?? []), ...(refJobs ?? [])]) jobs.set(j.id as string, j as MatchJob)
    return pickMatch(input, { trades: (trades ?? []) as MatchTrade[], workOrders: (workOrders ?? []) as MatchWorkOrder[], jobs: [...jobs.values()] })
  } catch (err) {
    console.error('[bills] matching failed:', err)
    return { tradeId: null, jobId: null, workOrderId: null, source: null, candidates: [] }
  }
}
