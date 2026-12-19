import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { listTradeAutoApprove, setTradeAutoApprove } from '@/lib/bills/auto-approve'

// Auto-approve per trade by voice and chat (tech spec §28.10): which trades'
// clean invoices approve themselves, their track record, and switching one
// on or off — the same lib/bills/auto-approve.ts as the Auto-approve screen.

const db = (ctx: McpContext) => ctx.supabase as unknown as SupabaseClient
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

export const billAutoApproveTool: McpTool = {
  name: 'bill_auto_approve',
  title: 'Auto-approve a trade\'s invoices',
  description: [
    'Which trades have their clean invoices approve themselves, how the owner\'s own decisions on each trade\'s invoices went, and switching a trade on or off.',
    'action: list (default), on or off; trade: the trade\'s name (partly is fine). Only invoices on a work order, within the allocation and with every check passed approve themselves — never over the allocation, a possible duplicate or changed bank details; each shows in list_done_for_you and can be undone, which turns the trade off.',
    'Read back the trade and its track record and get a yes before switching one on.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['list', 'on', 'off'] },
      trade: { type: 'string', description: 'on / off: the trade\'s name.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  permission: 'bills.approve',

  async run(args, ctx): Promise<McpToolResult> {
    const trades = await listTradeAutoApprove(db(ctx), ctx.tenantId)
    const action = str(args.action) || 'list'
    if (action === 'list') {
      if (!trades.length) return { text: 'No trade invoices yet.', data: { trades: [] } }
      return {
        text: trades.map(t => `${t.trade_name}: ${t.enabled ? 'on' : 'off'} — ${t.record.accepted} of their last ${t.record.decided} invoices approved exactly as read${t.suggested ? ', ready (suggested)' : t.record.ready ? ', clears the bar' : ''}${t.auto_count ? `, ${t.auto_count} approved by itself this month` : ''}${t.off_reason && !t.enabled ? ` (turned off: ${t.off_reason})` : ''}.`).join('\n'),
        data: { trades: trades.map(t => ({ trade: t.trade_name, enabled: t.enabled, suggested: t.suggested, accepted: t.record.accepted, decided: t.record.decided, ready: t.record.ready, auto_count: t.auto_count })) },
      }
    }
    const q = str(args.trade).toLowerCase()
    if (!q) return { text: 'Which trade?', isError: true }
    const matches = trades.filter(t => t.trade_name.toLowerCase().includes(q))
    if (matches.length !== 1) {
      return { text: matches.length ? `More than one trade matches: ${matches.map(t => t.trade_name).join(', ')}.` : `No trade matching "${str(args.trade)}" has sent invoices.`, isError: true }
    }
    const t = matches[0]
    await setTradeAutoApprove(db(ctx), { tenantId: ctx.tenantId, userId: ctx.userId, tradeId: t.trade_id, enabled: action === 'on' })
    return {
      text: action === 'on'
        ? `Auto-approve is on for ${t.trade_name}: their clean invoices will approve themselves and show in Done for you.${t.record.ready ? '' : ` Note: only ${t.record.accepted} of ${t.record.decided} decisions so far, short of the usual ${t.record.needed}.`}`
        : `Auto-approve is off for ${t.trade_name}; their invoices will wait for approval.`,
      data: { trade: t.trade_name, enabled: action === 'on' },
    }
  },
}
