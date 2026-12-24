import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// The connector key is the only thing standing between the internet and the
// app's data: anything but the exact key in the Authorization header is a 401.

const SECRET = 'a'.repeat(40)
const users = [{ id: 'u1', tenant_id: 't1' }]
const client = {
  from: () => {
    let id: unknown
    const b = {
      select: () => b,
      eq: (_c: string, v: unknown) => { id = v; return b },
      maybeSingle: async () => ({ data: users.find(u => u.id === id) ?? null, error: null }),
    }
    return b
  },
}
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => client }))

const { POST, GET } = await import('@/app/api/mcp/route')
const { mcpContextFor, keyFromAuthorization } = await import('../auth')

const post = (authorization: string | null, body: unknown) =>
  POST(new NextRequest('https://app.test/api/mcp', {
    method: 'POST',
    headers: authorization ? { authorization } : {},
    body: JSON.stringify(body),
  }))

beforeEach(() => {
  vi.stubEnv('MCP_CONNECTOR_SECRET', SECRET)
  vi.stubEnv('MCP_USER_ID', 'u1')
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('mcp auth', () => {
  it('reads the key from a Bearer header or a bare value', () => {
    expect(keyFromAuthorization(`Bearer ${SECRET}`)).toBe(SECRET)
    expect(keyFromAuthorization(` bearer  ${SECRET} `)).toBe(SECRET)
    expect(keyFromAuthorization(SECRET)).toBe(SECRET)
    expect(keyFromAuthorization(`Bearer${SECRET}`)).toBe(SECRET)
    expect(keyFromAuthorization(`Bearer: ${SECRET}`)).toBe(SECRET)
    expect(keyFromAuthorization(null)).toBe('')
  })

  it('accepts only the exact key, and resolves the tenant from MCP_USER_ID', async () => {
    expect(await mcpContextFor(`Bearer ${SECRET}`)).toMatchObject({ tenantId: 't1', userId: 'u1' })
    expect(await mcpContextFor(`Bearer ${SECRET}x`)).toBeNull()
    expect(await mcpContextFor(null)).toBeNull()
    expect(await mcpContextFor('Bearer ')).toBeNull()
  })

  it('ignores whitespace pasted into the env vars', async () => {
    vi.stubEnv('MCP_CONNECTOR_SECRET', ` ${SECRET}\n`)
    vi.stubEnv('MCP_USER_ID', 'u1\n')
    expect(await mcpContextFor(`Bearer ${SECRET}`)).toMatchObject({ tenantId: 't1', userId: 'u1' })
  })

  it('stays off when the secret is too short or the user is unknown', async () => {
    vi.stubEnv('MCP_CONNECTOR_SECRET', 'short')
    expect(await mcpContextFor('Bearer short')).toBeNull()
    vi.stubEnv('MCP_CONNECTOR_SECRET', SECRET)
    vi.stubEnv('MCP_USER_ID', 'nobody')
    expect(await mcpContextFor(`Bearer ${SECRET}`)).toBeNull()
  })
})

describe('mcp route', () => {
  it('401s a missing or wrong key', async () => {
    expect((await post(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401)
    expect((await post('Bearer wrong', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status).toBe(401)
  })

  it('answers requests with JSON and notifications with 202', async () => {
    const list = await post(`Bearer ${SECRET}`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(list.status).toBe(200)
    expect(list.headers.get('cache-control')).toBe('no-store')
    const body = await list.json() as { result: { tools: { name: string }[] } }
    expect(body.result.tools.map(t => t.name)).toEqual([
      'find_job', 'get_job_summary', 'get_job_history', 'add_job_note', 'add_job_appointment', 'book_inspection', 'get_field_app_link', 'book_trade_visit', 'get_schedule', 'list_unbooked', 'list_done_for_you', 'undo_done_for_you', 'remember', 'pass_on', 'get_office_memory', 'read_manual', 'update_manual', 'close_job', 'reopen_job', 'update_job_details', 'update_job_contact',
      'find_work_orders', 'get_work_order', 'create_work_orders_from_quote', 'create_work_order', 'update_work_order', 'edit_work_order_items',
      'get_work_order_email', 'send_work_order',
      'list_job_documents', 'get_document_email', 'preview_document', 'send_documents', 'get_clearance_certificate', 'send_clearance_certificate', 'get_inspection_package', 'send_inspection_package',
      'get_quote', 'find_line_items', 'create_quote', 'update_quote', 'approve_quote', 'edit_quote_items',
      'get_invoice', 'create_invoice', 'update_invoice', 'edit_invoice_items', 'void_invoice',
      'get_report', 'create_report', 'update_report',
      'get_job_excess', 'set_job_excess_decision',
      'get_signing', 'send_for_signature', 'resend_signing_request',
      'list_insurer_orders', 'find_order_emails', 'create_order_from_email', 'lodge_order',
      'update_insurer_order', 'link_order_to_job',
      'list_job_emails', 'get_email', 'reply_to_email',
      'read_email_attachment', 'save_email_photos', 'save_email', 'link_email_to_job',
      'recover_dropped_emails',
      'list_mailbox',
      'read_conversation',
      'organise_emails',
      'list_job_files',
      'get_job_photo',
      'send_email',
      'save_draft',
      'file_conversation',
      'get_briefing',
      'get_job_plan',
      'plan_job',
      'list_action_cards',
      'read_action_card',
      'confirm_action_card',
      'clear_action_card',
      'undo_auto_card',
      'update_action_card',
      'star_email',
      'set_follow_up',
      'add_todo',
      'list_follow_ups',
      'change_follow_up',
      'list_waiting_on',
      'list_approvals',
      'decide_approval',
      'list_activity',
      'find_contact',
      'get_business', 'add_business', 'update_business', 'delete_business',
      'send_text',
      'list_texts',
      'call_phone',
      'get_health_check',
      'get_ai_costs',
      'list_health_suggestions',
      'decide_health_suggestion',
      'get_automation_board', 'list_card_stages', 'decide_card_stage',
      'list_bills',
      'get_bill',
      'decide_bill',
      'get_job_costs',
      'list_payment_runs',
      'get_payment_run',
      'create_payment_run',
      'update_payment_run',
      'send_remittances',
      'bill_auto_approve',
      'list_statements',
    ])

    const note = await post(`Bearer ${SECRET}`, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(note.status).toBe(202)
  })

  it('has no stream to offer on GET', async () => {
    const res = await GET(new NextRequest('https://app.test/api/mcp', { headers: { authorization: `Bearer ${SECRET}` } }))
    expect(res.status).toBe(405)
  })
})
