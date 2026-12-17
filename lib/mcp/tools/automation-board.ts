import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpTool, McpToolResult } from '@/lib/mcp/server'
import { automationBoard, type AutomationBoard, type BoardKind } from '@/lib/learning/board'

// The automation board by voice and in the assistant chat (tech spec §24.12,
// §10b): the same automationBoard as Settings → Automation board. Read-only,
// like the page, so no permission.

const db = (ctx: { supabase: unknown }) => ctx.supabase as SupabaseClient

const name = (k: BoardKind, labels: Record<string, string>) => {
  const n = labels[k.kind] ?? k.kind.replace(/[_:]/g, ' ')
  return k.feature === 'action_card' ? `whole cards: ${n}` : n
}
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`)

/** The board as a few spoken sentences */
export function describeBoard(b: AutomationBoard, labels: Record<string, string>): string {
  const lines: string[] = []
  const week = b.weeks.at(-1)
  const before = b.weeks.at(-5)
  if (!week || week.share == null) lines.push('Nothing done this week yet, by IRC or by you.')
  else {
    const change = before?.share != null ? ` — ${week.share === before.share ? 'the same as' : week.share > before.share ? `up ${week.share - before.share} points on` : `down ${before.share - week.share} points on`} four weeks ago` : ''
    lines.push(`This week IRC did ${week.share}% of the work by itself and right: ${week.by_itself} done by itself, ${week.by_person} decided by you, ${week.wrong} undone or corrected${change}.`)
  }
  const by = (s: BoardKind['status']) => b.kinds.filter(k => k.status === s)
  const running = by('running')
  const ready = by('ready')
  const earning = by('earning')
  const off = by('turned_off')
  if (running.length) lines.push(`Running by itself: ${list(running.map(k => name(k, labels)))}.`)
  if (ready.length) lines.push(`Ready to turn on, on the Learning page: ${list(ready.map(k => name(k, labels)))}.`)
  if (earning.length) lines.push(`Closest to ready: ${list(earning.slice(0, 3).map(k => `${name(k, labels)} (${k.to_go} more untouched in a row)`))}.`)
  if (off.length) lines.push(`Turned off after an undo: ${list(off.map(k => `${name(k, labels)}${k.off_reason ? ` — ${k.off_reason}` : ''}`))}.`)
  if (!b.kinds.length) lines.push('No kind of step has a track record yet.')
  const acting = b.self_acting.filter(s => s.done)
  if (acting.length) lines.push(`Already done by itself in the last 30 days: ${list(acting.map(s => `${s.label.toLowerCase()}, ${s.right} of ${s.done} left as IRC did them`))}.`)
  if (b.undos.length) lines.push(`${b.undos.length} undone in the last 30 days: ${list(b.undos.slice(0, 3).map(u => `${u.title}${u.why ? ` (${u.why})` : ''}`))}.`)
  if (b.held_back.length) lines.push(`${b.held_back.length} new lesson${b.held_back.length === 1 ? ' was' : 's were'} held back for going against your past decisions.`)
  const toBuild = b.settled.filter(l => l.suggestion?.status !== 'done' && l.suggestion?.status !== 'dismissed')
  if (toBuild.length) lines.push(`${toBuild.length} lesson${toBuild.length === 1 ? ' has' : 's have'} settled and can become plain code, for example: ${toBuild[0].lesson}`)
  if (b.open_questions) lines.push(`${b.open_questions} question${b.open_questions === 1 ? '' : 's'} waiting in the briefing.`)
  return lines.join('\n')
}

export const getAutomationBoard: McpTool = {
  name: 'get_automation_board',
  title: 'Automation board',
  description: [
    'How much of the work IRC now does by itself: this week\'s share done by itself and right (against four weeks ago), each kind of step running by itself, ready to turn on, how many more untouched decisions it needs, or turned off after an undo;',
    'what already acts by itself (to-dos from promises, trades\' days, chase dates) and how often it was right; what was undone lately; lessons held back; and lessons settled enough to become plain code.',
    'Use for "how much is IRC doing by itself", "what\'s close to running on its own", "how\'s the automation going".',
  ].join(' '),
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(_args, ctx): Promise<McpToolResult> {
    // Loaded here: auto-confirm reads the tool list, which holds this tool
    const { KIND_LABELS, stepKinds } = await import('@/lib/actions/auto-confirm')
    const [board, steps] = await Promise.all([automationBoard(db(ctx), ctx.tenantId), stepKinds()])
    const labels: Record<string, string> = { ...KIND_LABELS, ...Object.fromEntries(steps.map(k => [k.kind, k.label])) }
    return {
      text: describeBoard(board, labels),
      data: {
        this_week: board.weeks.at(-1) ?? null,
        weeks: board.weeks,
        kinds: board.kinds.map(k => ({ ...k, label: name(k, labels) })),
        self_acting: board.self_acting,
        undos: board.undos,
        held_back: board.held_back,
        settled: board.settled.map(l => ({ lesson: l.lesson, applies_when: l.applies_when, times: l.support_count, suggestion_id: l.suggestion?.id ?? null, suggestion_status: l.suggestion?.status ?? null })),
        open_questions: board.open_questions,
      },
    }
  },
}
