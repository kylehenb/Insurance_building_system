import type { SupabaseClient } from '@supabase/supabase-js'
import type { McpContext, McpTool, McpToolResult } from '@/lib/mcp/server'
import { permissionLevel, refusalMessage } from '@/lib/permissions/resolve'
import { listStatements, PROBLEM_STATUSES } from '@/lib/bills/statements'

// Supplier statements by voice and chat (tech spec §28.11): which statements
// have come in and what didn't match the invoices on record — the same
// lib/bills/statements.ts as the Statements screen. Read-only; checking one
// off is done on the screen.

const db = (ctx: McpContext) => ctx.supabase as unknown as SupabaseClient
const money = (n: number | null | undefined) => (n == null ? 'no balance' : `$${Number(n).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)

export const listStatementsTool: McpTool = {
  name: 'list_statements',
  title: 'Supplier statements',
  description: [
    'Statements of account that trades and suppliers emailed, each checked against the invoices on record: invoices IRC never received, amounts that differ, declined or paid ones they still show owing, and IRC\'s unpaid ones they don\'t list.',
    'Use for "any statements to check", "does the Bunnings statement match". status: to_review (default) or all. supplier: only statements whose sender\'s name contains this.',
  ].join(' '),
  inputSchema: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['to_review', 'all'] },
      supplier: { type: 'string', description: 'Only this trade or supplier (name contains).' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },

  async run(args, ctx): Promise<McpToolResult> {
    const level = await permissionLevel(ctx.tenantId, ctx.userId, 'bills.approve', ctx.supabase)
    if (level !== 'allowed') return { text: refusalMessage('bills.approve', level), isError: true }
    const q = typeof args.supplier === 'string' ? args.supplier.trim().toLowerCase() : ''
    const rows = (await listStatements(db(ctx), ctx.tenantId, { status: args.status === 'all' ? 'all' : 'to_review', limit: 20 }))
      .filter(s => !q || (s.supplier_name ?? '').toLowerCase().includes(q))
    if (!rows.length) return { text: q ? `No statements from "${q}".` : 'No statements to check.', data: { statements: [] } }
    return {
      text: rows.map(s => {
        const problems = s.results.filter(r => PROBLEM_STATUSES.includes(r.status))
        const head = `${s.supplier_name ?? s.from_email ?? 'A supplier'}, statement ${s.statement_date ?? 'undated'}, balance ${money(s.closing_balance)}`
        if (s.read_status === 'failed') return `${head}: couldn't be read — check the PDF by hand.`
        return problems.length ? `${head}: ${problems.map(r => r.message).join(' ')}${s.todo_card_id ? ' (a to-do to chase it is on the list)' : ''}` : `${head}: every invoice matches.`
      }).join('\n'),
      data: { statements: rows.map(s => ({ supplier: s.supplier_name, statement_date: s.statement_date, balance: s.closing_balance, status: s.status, problems: s.results.filter(r => PROBLEM_STATUSES.includes(r.status)) })) },
    }
  },
}
