import Anthropic from '@anthropic-ai/sdk'
import type { SupabaseClient } from '@supabase/supabase-js'
import { trackAi } from '@/lib/health/ai-usage'
import { logError } from '@/lib/health/errors'
import { formatManual, listPages, pagesFor, type ManualPage } from '@/lib/manual/pages'
import { DEBRIEF_MODEL, MAX_POINTS, MAX_SAID, saveTakeaways, TAKEAWAYS, type CurrentLesson, type DebriefPoint } from './debrief'
import { recordLearning } from './events'
import { OFFICE } from './lessons'
import { permissionLevel } from '@/lib/permissions/resolve'
import { setStandard, SLIP_STEPS } from './slips'

// Sorting what the owner says (tech spec §24.9; plan Phase 2). IRC never
// hears the conversation in the Claude app, so Claude passes on what matters
// (pass_on, or owner_said on a tool that changes something), and the in-app
// chat passes on what's typed. A small model reads it beside the office
// manual and what IRC already knows, and decides like a good new employee:
// nothing to keep; a one-off (kept as a case, not a rule); a rule for a
// situation or a change to how the office works (saved as a lesson that
// works at once, and merged into the manual overnight); or a big change.
// It asks only when getting it wrong would matter: straight away when it's
// high stakes and contradicts what the office does or changes a lot, and
// otherwise it decides, marks the lesson provisional, and holds any question
// for the next briefing.

export const SORT_MODEL = process.env.AI_SORT_MODEL || DEBRIEF_MODEL
export const CLAUDE_READS = ['one_off', 'situation', 'workflow', 'big', 'feedback'] as const
export type ClaudeRead = typeof CLAUDE_READS[number]
export type SortSource = 'pass_on' | 'owner_said' | 'chat'
export type SortDecision = 'nothing' | 'one_off' | 'situation' | 'workflow' | 'big'

export type SortResult = {
  decision: SortDecision
  stakes: 'high' | 'low'
  /** Lessons saved or updated (work at once) */
  saved: DebriefPoint[]
  /** Lessons retired ("just that time", "forget that") */
  dropped: string[]
  /** One short line for Claude's reply when something was kept; null otherwise */
  noted: string | null
  /** Ask this now, before anything is kept */
  ask_now: { question_id: string; question: string } | null
  /** Held for the next briefing */
  later_question: { question_id: string; question: string } | null
  /** Manual pages it touches */
  pages: string[]
  /** Steps whose standard (how fast) the owner set (§24.11) */
  standards?: string[]
}

const NOTHING: SortResult = { decision: 'nothing', stakes: 'low', saved: [], dropped: [], noted: null, ask_now: null, later_question: null, pages: [] }

const SORT_TOOL: Anthropic.Beta.BetaTool = {
  name: 'sort_what_was_said',
  description: 'Record how to treat what the owner said. Call it once.',
  input_schema: {
    type: 'object',
    properties: {
      decision: {
        type: 'string', enum: ['nothing', 'one_off', 'situation', 'workflow', 'big'],
        description: 'nothing: no lesson (chit-chat, an instruction for this task only with no "why", thinking aloud). one_off: about this time only. situation: a rule for a person, company, insurer or kind of job. workflow: changes how the office does something. big: changes several stages or pages at once.',
      },
      stakes: { type: 'string', enum: ['high', 'low'], description: 'high: getting it wrong would cost money, upset an insurer, or change what goes out to homeowners. low: everything else.' },
      points: { ...(TAKEAWAYS.input_schema.properties as Record<string, Record<string, unknown>>).points, description: 'For situation, workflow and big: the takeaways, as narrow as what was said. Empty otherwise.' },
      certain: { type: 'boolean', description: 'true when they said it as a rule ("always", "never", "from now on", "every time") or answered a question saying so; false when you are inferring that it is general.' },
      confirm: { type: 'array', items: { type: 'string' }, description: 'L refs of PROVISIONAL lessons that what was said bears out.' },
      drop: { type: 'array', items: { type: 'string' }, description: 'L refs of lessons to retire: they said it was only that time, or to forget it, or it is plainly wrong now.' },
      pages: { type: 'array', items: { type: 'string' }, description: 'The manual page paths it touches (from MANUAL PAGES).' },
      contradicts: { type: 'string', description: 'If it goes against the manual or a current lesson: what the office said or did before, in a few words. Empty otherwise.' },
      question: { type: 'string', description: 'Only if getting it wrong would matter: one short, plain question to the owner ("Last month you said X — has that changed?", "Just this job, or every Allianz job?", "That changes quotes, work orders and invoicing — is that right?"). Empty when you can decide.' },
      standards: {
        type: 'array',
        description: 'Only when the owner says how fast one of these steps should happen ("signature requests go the same day", "invoice within two days of finishing"): the step and the hours. Never from how long things have taken.',
        items: {
          type: 'object',
          properties: {
            step: { type: 'string', enum: SLIP_STEPS.map(x => x.key), description: SLIP_STEPS.map(x => `${x.key}: ${x.label}`).join('; ') },
            within_hours: { type: 'number', description: 'Same day / as soon as possible: 24. Within two days: 48. Within an hour: 1.' },
          },
          required: ['step', 'within_hours'],
        },
      },
      noted: { type: 'string', description: 'When something is kept: one short line Claude can say, starting "Noted:" ("Noted: Allianz make safes — copy the assessor in."). Empty otherwise.' },
    },
    required: ['decision', 'stakes', 'points', 'certain'],
  },
}

export const SORT_SYSTEM_PROMPT = `You are the office assistant of Insurance Repair Co (building insurance repairs in Perth), learning how the owner works the way a good new employee would. Claude (the owner's assistant) has passed on something the owner said, or the owner typed it to IRC's chat. Decide what to keep, using the office manual and what IRC already knows.

- Keep what matters for next time: corrections ("no, write it like this"), the reason something is done, preferences, "always" and "never", workflows ("every time X, also Y"). Use their meaning and their words; add nothing of your own.
- A plain instruction to do something now ("send it", "book Thursday", "what's on today?") is nothing. A detail true for this job only is a one-off. Don't turn a one-off into a rule.
- Scope every takeaway as narrowly as was said. shared: true for people, companies, insurers and how the office writes and works.
- If a takeaway updates a CURRENT LESSON, give its ref in replaces instead of adding a near-duplicate.
- Timing ("within a day", "same day") only from what the owner says, never from how slow things have been.
- Claude's own read of it is a hint, not a ruling.
- Ask only when getting it wrong would matter: you can't tell "this time" from "always" and the difference matters; it contradicts the manual or a lesson; or it changes several pages at once. Otherwise decide. Never ask just because you can. If the owner has said not to ask about something, don't.
- When THE QUESTION IRC ASKED is shown, what was said is the owner's answer: keep (or drop) what it settles, confirm or drop the PROVISIONAL lessons it concerns, and ask nothing more about it.`

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const refList = (v: unknown) => (Array.isArray(v) ? v.map(str).filter(Boolean) : [])

/** Teaching IRC needs the same permission as teaching from a card (actions.review) */
export async function mayTeach(db: SupabaseClient, tenantId: string, userId: string): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (await permissionLevel(tenantId, userId, 'actions.review', db as any)) === 'allowed'
}

/** Too short or plainly not something to learn from (a yes, a thanks, a quick question): no model call */
export function worthSorting(said: string): boolean {
  const s = said.trim()
  if (s.split(/\s+/).length < 4) return false
  if (/^(yes|yep|yeah|yup|ok|okay|sure|go|go ahead|do it|send it|thanks|thank you|cheers|no|nope|next|skip)\b[\s\S]{0,30}$/i.test(s)) return false
  const learning = /\b(always|never|remember|next time|from now|every time|don't|do not|should|shouldn't|prefer|instead|wrong|because|rather|like it|likes|hates|stop|make sure)\b/i
  if (/\?\s*$/.test(s) && !learning.test(s)) return false
  return true
}

type Question = { id: string; question: string; said: string | null; pending: Record<string, unknown>[]; lesson_ids: string[] }

/**
 * Sorts what the owner said and keeps what it should. Never throws (the
 * learning must not get in the way of the work): on a failure nothing is kept
 * beyond the recorded words.
 */
export async function sortSaid(db: SupabaseClient, params: {
  tenantId: string
  userId: string | null
  said: string
  source: SortSource
  claudeRead?: ClaudeRead | null
  /** A person, company, insurer, job or stage, if clear */
  about?: string | null
  /** What was going on ("replying to Dave's email on IRC1068") */
  during?: string | null
  /** The open question this answers */
  questionId?: string | null
  client?: Pick<Anthropic, 'beta'>
  now?: Date
}): Promise<SortResult> {
  const said = params.said.trim().slice(0, MAX_SAID)
  if (!said) return NOTHING
  const about = str(params.about) || null
  const during = str(params.during) || null
  try {
    await recordLearning(db, {
      tenantId: params.tenantId, feature: OFFICE, kind: params.source, userId: params.userId,
      situation: { kind: params.source, about, claude_read: params.claudeRead ?? null },
      situationText: about ? `Said about ${about}` : 'Said to IRC', changes: during ? [during] : [], outcome: 'instructed', instruction: said,
    })

    let question: Question | null = null
    if (params.questionId) {
      const { data } = await db.from('learning_questions').select('id, question, said, pending, lesson_ids')
        .eq('tenant_id', params.tenantId).eq('id', params.questionId).eq('status', 'open').maybeSingle()
      question = (data as Question | null) ?? null
    }

    // What IRC already knows: the manual pages that apply, and the current lessons
    const all = await listPages(db, params.tenantId).catch(() => [] as ManualPage[])
    const wide = !about || params.claudeRead === 'workflow' || params.claudeRead === 'big'
    const pages = pagesFor(all, { people: about ? [about] : [], insurer: about, allStages: wide })
    const { data: lessonRows } = await db.from('learning_lessons').select('id, feature, applies_when, lesson, provisional')
      .eq('tenant_id', params.tenantId).eq('status', 'active').in('feature', ['action_card', OFFICE])
      .order('updated_at', { ascending: false }).limit(40)
    const lessons = (lessonRows as CurrentLesson[] | null) ?? []
    // The answered question's provisional lessons are always in view
    const missing = (question?.lesson_ids ?? []).filter(id => !lessons.some(l => l.id === id))
    if (missing.length) {
      const { data } = await db.from('learning_lessons').select('id, feature, applies_when, lesson, provisional').eq('tenant_id', params.tenantId).in('id', missing)
      lessons.push(...((data as CurrentLesson[] | null) ?? []))
    }
    const refs = new Map(lessons.map((l, i) => [`L${i + 1}`, l]))

    const prompt = [
      `MANUAL PAGES\n${all.length ? all.map(p => `- ${p.path}: ${p.title}`).join('\n') : '(no manual written yet)'}`,
      pages.length ? formatManual(pages) : '',
      `CURRENT LESSONS\n${lessons.length ? [...refs].map(([r, l]) => `${r}${l.provisional ? ' PROVISIONAL' : ''} When: ${l.applies_when} — ${l.lesson}`).join('\n') : '(none)'}`,
      question ? `THE QUESTION IRC ASKED\n${question.question}${question.said ? `\n(about what the owner said: "${question.said}")` : ''}${question.pending.length ? `\nWhat IRC would keep if the answer is yes:\n${question.pending.map(p => `- When: ${str(p.applies_when)} — ${str(p.lesson)}`).join('\n')}` : ''}` : '',
      `WHAT WAS GOING ON\n${during ?? '(not said)'}${about ? `\nAbout: ${about}` : ''}${params.claudeRead ? `\nClaude's read: ${params.claudeRead}` : ''}\nPassed on by: ${params.source === 'chat' ? 'typed in IRC\'s chat' : params.source === 'owner_said' ? 'Claude, with an action it took' : 'Claude, by voice'}`,
      `WHAT THE OWNER SAID\n"${said}"`,
    ].filter(Boolean).join('\n\n')

    const client = params.client ?? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    const response = await trackAi({ feature: 'learning-sort', provider: 'anthropic', model: SORT_MODEL, tenantId: params.tenantId }, () => client.beta.messages.create({
      model: SORT_MODEL,
      max_tokens: 2000,
      system: SORT_SYSTEM_PROMPT,
      tools: [SORT_TOOL],
      tool_choice: { type: 'tool', name: SORT_TOOL.name },
      messages: [{ role: 'user', content: prompt }],
    } as Anthropic.Beta.MessageCreateParamsNonStreaming))
    const call = response.content.find((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use' && b.name === SORT_TOOL.name)
    if (!call) {
      await logError('learning-sort', new Error('No sorting in the reply'), { tenantId: params.tenantId, detail: { said: said.slice(0, 200) } })
      return NOTHING
    }
    const out = call.input as Record<string, unknown>
    const decision = (['nothing', 'one_off', 'situation', 'workflow', 'big'] as const).find(d => d === out.decision) ?? 'nothing'
    const stakes = out.stakes === 'high' ? 'high' : 'low'
    const keeps = decision === 'situation' || decision === 'workflow' || decision === 'big'
    const points = keeps && Array.isArray(out.points) ? (out.points as Record<string, unknown>[]).slice(0, MAX_POINTS) : []
    const certain = out.certain === true || !!question
    const contradicts = str(out.contradicts)
    const asked = str(out.question)
    const pagePaths = refList(out.pages).filter(p => all.some(a => a.path === p))
    const now = (params.now ?? new Date()).toISOString()

    // Bear out or retire lessons
    const dropped: string[] = []
    for (const ref of refList(out.drop)) {
      const l = refs.get(ref)
      if (!l) continue
      await db.from('learning_lessons').update({ status: 'retired', retired_reason: `The owner said: "${said.slice(0, 200)}"`, updated_at: now }).eq('tenant_id', params.tenantId).eq('id', l.id)
      dropped.push(l.id)
    }
    for (const ref of refList(out.confirm)) {
      const l = refs.get(ref)
      if (l?.provisional) await db.from('learning_lessons').update({ provisional: false, updated_at: now }).eq('tenant_id', params.tenantId).eq('id', l.id)
    }

    // How fast a step should happen, in the owner's words: the office's standard (§24.11)
    const standardsSet: string[] = []
    if (stakes !== 'high' || !str(out.question) || question) {
      for (const st of Array.isArray(out.standards) ? out.standards as Record<string, unknown>[] : []) {
        if (await setStandard(db, params.tenantId, str(st.step), Number(st.within_hours), said, params.userId).catch(() => false)) standardsSet.push(str(st.step))
      }
    }

    // An answer closes its question
    if (question) {
      await db.from('learning_questions').update({ status: 'answered', answer: said, answered_at: now }).eq('tenant_id', params.tenantId).eq('id', question.id)
    }

    // Ask now only by voice, at high stakes, when it goes against what the office does or changes a lot
    const askNow = !question && params.source === 'pass_on' && !!asked && stakes === 'high' && (!!contradicts || decision === 'big')
    if (askNow) {
      const { data } = await db.from('learning_questions').insert({
        tenant_id: params.tenantId, user_id: params.userId, question: asked, said, about, during, stakes, ask: 'now', status: 'open', pending: points, asked_at: now,
      }).select('id').single()
      if (data) return { decision, stakes, saved: [], dropped, noted: null, ask_now: { question_id: (data as { id: string }).id, question: asked }, later_question: null, pages: pagePaths, standards: standardsSet }
    }

    // Decide: what was said as a rule is kept as one; what IRC inferred works at once but is provisional
    const saved = points.length
      ? await saveTakeaways(db, params.tenantId, OFFICE, points, refs, { provisional: () => !certain })
      : []
    let laterQuestion: SortResult['later_question'] = null
    if (!question && asked) {
      const { data } = await db.from('learning_questions').insert({
        tenant_id: params.tenantId, user_id: params.userId, question: asked, said, about, during, stakes, ask: 'briefing', status: 'open', pending: [], lesson_ids: saved.map(s => s.id),
      }).select('id').single()
      if (data) laterQuestion = { question_id: (data as { id: string }).id, question: asked }
    }
    const noted = saved.length || dropped.length || standardsSet.length
      ? (str(out.noted) || `Noted: ${[...saved.map(s => s.lesson), ...standardsSet.map(k => `${SLIP_STEPS.find(x => x.key === k)!.label} — the office's standard now.`)].join(' ') || 'dropped what that was about.'}`).slice(0, 300)
      : null
    return { decision, stakes, saved, dropped, noted, ask_now: null, later_question: laterQuestion, pages: pagePaths, standards: standardsSet }
  } catch (err) {
    await logError('learning-sort', err, { tenantId: params.tenantId, detail: { source: params.source } })
    return NOTHING
  }
}

/**
 * The questions held for the briefing, oldest first, marked as asked. Ones
 * nobody answered within two weeks are dropped (their lessons stay
 * provisional, for later cases to confirm or retire).
 */
export async function briefingQuestions(db: SupabaseClient, tenantId: string, opts: { limit?: number; now?: Date } = {}): Promise<{ id: string; question: string; stakes: string }[]> {
  const now = opts.now ?? new Date()
  try {
    const stale = new Date(now.getTime() - 14 * 86400000).toISOString()
    await db.from('learning_questions').update({ status: 'dropped' }).eq('tenant_id', tenantId).eq('status', 'open').lt('created_at', stale)
    // Asked before but not answered for two days: ask again
    const again = new Date(now.getTime() - 2 * 86400000).toISOString()
    const { data } = await db.from('learning_questions').select('id, question, stakes, asked_at')
      .eq('tenant_id', tenantId).eq('status', 'open').order('created_at', { ascending: true }).limit(20)
    const rows = ((data as { id: string; question: string; stakes: string; asked_at: string | null }[] | null) ?? [])
      .filter(q => !q.asked_at || q.asked_at < again)
      .slice(0, opts.limit ?? 5)
    if (rows.length) await db.from('learning_questions').update({ asked_at: now.toISOString() }).eq('tenant_id', tenantId).in('id', rows.map(q => q.id))
    return rows.map(({ id, question, stakes }) => ({ id, question, stakes }))
  } catch (err) {
    await logError('learning-sort', err, { tenantId, detail: { step: 'briefing questions' } })
    return []
  }
}
