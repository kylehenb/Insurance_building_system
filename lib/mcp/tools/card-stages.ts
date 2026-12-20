import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpTool, McpToolResult } from '@/lib/mcp/server'
import { decideStage, openOffers, stageReport } from '@/lib/learning/promote'
import { SITUATION_LABELS, SITUATION_TYPES, STAGES, STAGE_LABELS, type Stage } from '@/lib/learning/stages'

// Watch → try → on its own by voice and in the assistant chat (tech spec
// §24.13, §10b): where IRC is with each kind of job, and the owner's word on
// moving one up or down. The same functions as the offers on the phone.

const db = (ctx: { supabase: unknown }) => ctx.supabase as SupabaseClient
const KINDS = SITUATION_TYPES.map(t => `${t} (${SITUATION_LABELS[t].toLowerCase()})`).join(', ')

export const listCardStages: McpTool = {
  name: 'list_card_stages',
  title: 'What IRC is learning',
  description: [
    'Where IRC is with each kind of job: watching the owner handle it (and privately guessing), trying it with the owner checking, or doing it on its own — with its record, and any offer waiting for the owner\'s yes.',
    'Use for "what is IRC learning", "what can IRC do by itself", "how is IRC going on trade bookings". Read the offers out and ask; answer them with decide_card_stage.',
  ].join(' '),
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(_args, ctx): Promise<McpToolResult> {
    const rows = await stageReport(db(ctx), ctx.tenantId)
    const offers = rows.filter(r => r.offered)
    const moving = rows.filter(r => r.stage !== 'watch')
    const learning = rows.filter(r => r.stage === 'watch' && r.watched !== 'no guesses graded yet')
    const lines = [
      offers.length ? `Waiting for your yes:\n${offers.map(r => `- ${r.note ?? `${r.label}: ${STAGE_LABELS[r.offered!]}?`}`).join('\n')}` : 'No offers waiting.',
      moving.length ? `Trying or on its own:\n${moving.map(r => `- ${r.label}: ${STAGE_LABELS[r.stage].toLowerCase()}${r.tried ? ` — ${r.tried}` : ''}`).join('\n')}` : 'Nothing is being tried or done on its own yet.',
      learning.length ? `Watching:\n${learning.map(r => `- ${r.label}: ${r.watched}`).join('\n')}` : 'No guesses graded yet: IRC grades one each time you handle a job card.',
    ]
    return { text: lines.join('\n\n'), data: { stages: rows } }
  },
}

export const decideCardStage: McpTool = {
  name: 'decide_card_stage',
  title: 'Move a kind of job up or down',
  description: [
    'The owner\'s word on how much IRC does for one kind of job. Answer an offer from IRC with accept true (yes) or false (not yet — it won\'t ask again for a week), or set a stage outright: watch (the owner says what to do, IRC learns), supervised (IRC prepares each card for the owner to check, with a notification), alone (IRC does it itself; Undo puts it back to supervised).',
    'Use for "yes, start trying those", "not yet", "stop doing insurer emails yourself", "let IRC do trade bookings on its own". Read back what will change before calling.',
    `kind is one of: ${KINDS}.`,
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: [...SITUATION_TYPES] },
      accept: { type: 'boolean', description: 'The answer to IRC\'s offer for this kind.' },
      stage: { type: 'string', enum: [...STAGES], description: 'Or the stage to set outright.' },
    },
    required: ['kind'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  permission: 'settings.edit',

  async run(args, ctx): Promise<McpToolResult> {
    const kind = String(args.kind ?? '')
    const stage = STAGES.includes(args.stage as Stage) ? args.stage as Stage : null
    if (typeof args.accept !== 'boolean' && !stage) return { text: 'Say yes or not yet to IRC\'s offer (accept), or which stage to set.', isError: true }
    try {
      const out = await decideStage(db(ctx), ctx.tenantId, ctx.userId, kind, stage ? { stage } : { accept: args.accept as boolean })
      return { text: out.text, data: { kind: out.type, stage: out.stage } }
    } catch (err) {
      return { text: err instanceof Error ? err.message : 'That couldn\'t be changed.', isError: true }
    }
  },
}

/** For the briefing: offers waiting on the owner, in a line each ('' when none) */
export async function offersText(ctx: { supabase: unknown; tenantId: string }): Promise<string> {
  try {
    const offers = await openOffers(db(ctx), ctx.tenantId)
    if (!offers.length) return ''
    return `\n\nIRC is asking (answer with decide_card_stage):\n${offers.map(o => `- ${o.note ?? `${SITUATION_LABELS[o.situation_type]}: ${STAGE_LABELS[o.offered_stage!]}?`} (kind ${o.situation_type})`).join('\n')}`
  } catch {
    return ''
  }
}
