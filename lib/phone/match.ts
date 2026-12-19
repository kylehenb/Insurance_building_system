import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import { FIELD_APP_INSURER } from '@/lib/jobs/field-app'
import { samePhone, toE164 } from '@/lib/phone/numbers'

// Who is this number? For an incoming text or call, and for the name at the
// top of a conversation: the last text or call with the number (which keeps
// its job), then the trades directory, then insureds and site contacts on
// jobs. Midcity's jobs are another business and are left out.

type Db = SupabaseClient<Database>

export interface PhoneMatch {
  name: string | null
  contactType: 'insured' | 'trade' | 'other' | null
  jobId: string | null
  jobNumber: string | null
  tradeId: string | null
}

const NONE: PhoneMatch = { name: null, contactType: null, jobId: null, jobNumber: null, tradeId: null }

const JOBS_SCANNED = 600

interface JobRow { id: string; job_number: string; insured_name: string | null; insured_phone: string | null; contacts: unknown; insurer: string | null }

function contactsOf(job: JobRow): { name: string; phone: string }[] {
  return Array.isArray(job.contacts) ? (job.contacts as { name?: unknown; phone?: unknown }[])
    .filter(c => typeof c?.phone === 'string')
    .map(c => ({ name: typeof c.name === 'string' ? c.name : '', phone: c.phone as string })) : []
}

/** Jobs with this number for the insured or a site contact, newest first */
export async function jobsForPhone(db: Db, tenantId: string, raw: string): Promise<{ id: string; jobNumber: string; name: string | null }[]> {
  const e164 = toE164(raw)
  if (!e164) return []
  const { data } = await db.from('jobs')
    .select('id, job_number, insured_name, insured_phone, contacts, insurer')
    .eq('tenant_id', tenantId)
    .or(`insurer.is.null,insurer.neq.${FIELD_APP_INSURER}`)
    .order('created_at', { ascending: false })
    .limit(JOBS_SCANNED)
  const out: { id: string; jobNumber: string; name: string | null }[] = []
  for (const j of (data ?? []) as JobRow[]) {
    if (samePhone(j.insured_phone, e164)) { out.push({ id: j.id, jobNumber: j.job_number, name: j.insured_name }); continue }
    const c = contactsOf(j).find(x => samePhone(x.phone, e164))
    if (c) out.push({ id: j.id, jobNumber: j.job_number, name: c.name || j.insured_name })
  }
  return out
}

export async function matchPhone(db: Db, tenantId: string, raw: string): Promise<PhoneMatch> {
  const e164 = toE164(raw)
  if (!e164) return NONE

  // The last text or call with them: same person, same job
  const { data: last } = await db.from('communications')
    .select('contact_name, contact_type, job_id')
    .eq('tenant_id', tenantId).eq('contact_detail', e164).in('type', ['sms', 'phone'])
    .order('created_at', { ascending: false }).limit(5)
  const named = (last ?? []).find(c => c.contact_name)
  const withJob = (last ?? []).find(c => c.job_id)
  let jobNumber: string | null = null
  if (withJob?.job_id) {
    const { data: j } = await db.from('jobs').select('job_number').eq('tenant_id', tenantId).eq('id', withJob.job_id).maybeSingle()
    jobNumber = j?.job_number ?? null
  }
  if (named) {
    return {
      name: named.contact_name, contactType: (named.contact_type as PhoneMatch['contactType']) ?? 'other',
      jobId: withJob?.job_id ?? null, jobNumber, tradeId: null,
    }
  }

  // The trades directory
  const { data: trades } = await db.from('trades')
    .select('id, business_name, entity_name, primary_contact, contact_mobile, contact_office')
    .eq('tenant_id', tenantId)
  const trade = (trades ?? []).find(t => samePhone(t.contact_mobile, e164) || samePhone(t.contact_office, e164))
  if (trade) {
    const person = trade.primary_contact && trade.business_name ? `${trade.primary_contact} (${trade.business_name})` : trade.business_name || trade.entity_name || trade.primary_contact
    return { name: person, contactType: 'trade', jobId: withJob?.job_id ?? null, jobNumber, tradeId: trade.id }
  }

  // Insureds and site contacts on jobs
  const jobs = await jobsForPhone(db, tenantId, e164)
  if (jobs.length) {
    return { name: jobs[0].name, contactType: 'insured', jobId: withJob?.job_id ?? jobs[0].id, jobNumber: jobNumber ?? jobs[0].jobNumber, tradeId: null }
  }
  return { ...NONE, jobId: withJob?.job_id ?? null, jobNumber }
}

/**
 * Who to text or call about a job when no one is named: the primary site
 * contact (they get booking and access texts, tech spec §4.5a), else the
 * insured.
 */
export async function jobPhoneContact(db: Db, tenantId: string, jobId: string): Promise<{ name: string | null; phone: string } | null> {
  const { data: j } = await db.from('jobs').select('insured_name, insured_phone, contacts').eq('tenant_id', tenantId).eq('id', jobId).maybeSingle()
  if (!j) return null
  const contacts = Array.isArray(j.contacts) ? (j.contacts as { name?: unknown; phone?: unknown; roles?: unknown }[]) : []
  const site = contacts.find(c => Array.isArray(c.roles) && c.roles.includes('primary_site') && toE164(typeof c.phone === 'string' ? c.phone : null))
  if (site) return { name: typeof site.name === 'string' ? site.name : null, phone: toE164(site.phone as string)! }
  const insured = toE164(j.insured_phone)
  return insured ? { name: j.insured_name, phone: insured } : null
}
