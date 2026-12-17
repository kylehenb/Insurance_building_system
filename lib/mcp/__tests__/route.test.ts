import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { createHash } from 'node:crypto'

// The connector key is the only thing standing between the internet and the
// app's data: anything but an active personal key in the Authorization header
// is a 401.

const SECRET = 'irc_vk_' + 'a'.repeat(48)
const sha = (k: string) => createHash('sha256').update(k).digest('hex')
const tables: Record<string, Record<string, unknown>[]> = {
  users: [{ id: 'u1', tenant_id: 't1' }],
  voice_keys: [{ id: 'k1', tenant_id: 't1', user_id: 'u1', key_hash: sha(SECRET), revoked_at: null, last_used_at: new Date().toISOString() }],
}
const client = {
  from: (table: string) => {
    const filters: [string, unknown][] = []
    const b = {
      select: () => b,
      update: () => b,
      eq: (c: string, v: unknown) => { filters.push([c, v]); return b },
      is: (c: string, v: unknown) => { filters.push([c, v]); return b },
      maybeSingle: async () => ({ data: (tables[table] ?? []).find(r => filters.every(([c, v]) => r[c] === v)) ?? null, error: null }),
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

  it('accepts only an active personal key, acting as its owner', async () => {
    expect(await mcpContextFor(`Bearer ${SECRET}`)).toMatchObject({ tenantId: 't1', userId: 'u1', voiceKeyId: 'k1' })
    expect(await mcpContextFor(`Bearer ${SECRET}x`)).toBeNull()
    expect(await mcpContextFor(null)).toBeNull()
    expect(await mcpContextFor('Bearer ')).toBeNull()
  })

  it('no longer accepts the retired shared key', async () => {
    const shared = 's'.repeat(40)
    vi.stubEnv('MCP_CONNECTOR_SECRET', shared)
    vi.stubEnv('MCP_USER_ID', 'u1')
    expect(await mcpContextFor(`Bearer ${shared}`)).toBeNull()
    vi.unstubAllEnvs()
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
      'list_job_documents', 'get_document_email', 'preview_document', 'send_documents', 'get_inspection_package', 'send_inspection_package',
      'get_quote', 'find_line_items', 'create_quote', 'update_quote', 'approve_quote', 'edit_quote_items',
      'get_invoice', 'create_invoice', 'update_invoice', 'edit_invoice_items', 'void_invoice',
      'get_report', 'create_report', 'update_report',
      'get_job_excess', 'set_job_excess_decision',
      'get_signing', 'send_for_signature', 'resend_signing_request',
      'list_insurer_orders', 'find_order_emails', 'create_order_from_email', 'lodge_order',
      'update_insurer_order', 'link_order_to_job',
      'list_job_emails', 'get_email', 'reply_to_email',
      'read_email_attachment', 'save_email', 'link_email_to_job',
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
      'get_health_check',
      'get_ai_costs',
      'list_health_suggestions',
      'decide_health_suggestion',
    ])

    const note = await post(`Bearer ${SECRET}`, { jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(note.status).toBe(202)
  })

  it('has no stream to offer on GET', async () => {
    const res = await GET(new NextRequest('https://app.test/api/mcp', { headers: { authorization: `Bearer ${SECRET}` } }))
    expect(res.status).toBe(405)
  })
})
