import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/lib/supabase/database.types'
import type { PermissionKey } from '@/lib/permissions/catalogue'
import { permissionLevel, refusalMessage } from '@/lib/permissions/resolve'
import { requestApproval } from '@/lib/approvals/service'
import { recordVoiceCall, type ActivityTrigger } from '@/lib/activity/log'
import { later } from '@/lib/background'
import { mayTeach, sortSaid, worthSorting } from '@/lib/learning/sort'

// Minimal MCP server (Streamable HTTP, stateless, JSON responses) for the
// Claude voice connector. Only what a tools-only server needs: initialize,
// ping, tools/list and tools/call. Tools live in lib/mcp/tools and must call
// the same lib/ functions the app's buttons use — see AGENTS.md.

export interface McpContext {
  /** Service client — every query must filter on tenantId */
  supabase: SupabaseClient<Database>
  tenantId: string
  /** The app user the connector acts as */
  userId: string
  /** The personal key used (none for the shared key) */
  voiceKeyId?: string
  /** Set when the in-app assistant is calling rather than the voice connector */
  via?: 'chat'
  /** What set the call off — a card's step (the card) — for the who-did-what log */
  trigger?: ActivityTrigger
}

export interface McpToolResult {
  /** Plain-language summary Claude reads (and may speak) */
  text: string
  /** The same facts as data */
  data?: Record<string, unknown>
  /** True when the request couldn't be done — text says why */
  isError?: boolean
  /** Images for Claude to look at (base64), sent as image content */
  images?: { data: string; mimeType: string }[]
}

export interface McpTool {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }
  /**
   * What the connector's user must be allowed to do (lib/permissions).
   * Required for any tool that changes or sends something. At "needs
   * approval" the call is queued for approval instead of run.
   */
  permission?: PermissionKey
  /** The tool checks the caller's permission itself (e.g. deciding approvals) */
  checksOwnPermission?: true
  /**
   * Runs (not queued) at "needs approval": the tool only prepares something
   * the user finishes themselves, e.g. a draft (as the Mail page lets them
   * write drafts). "Not allowed" still refuses.
   */
  runsAtApproval?: true
  /** Offered by the voice connector only, not the in-app chat */
  voiceOnly?: true
  run(args: Record<string, unknown>, ctx: McpContext): Promise<McpToolResult>
}

/** Newest first; the first is offered when the client asks for one we don't know. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

export const SERVER_INSTRUCTIONS = [
  'You are helping the owner of Insurance Repair Co run jobs in their IRC Master system, often by voice.',
  'Keep answers short and spoken-friendly: say trade names, amounts and dates, not ids.',
  'When a request is ambiguous (which job, which trade, several work orders for the same trade), ask before acting.',
  'Always pass on the warnings a tool returns (no email address, $0 amount, already sent).',
  'Before anything that sends an email or changes a record, read back what will happen and wait for a clear yes.',
  'Action cards: "next", "skip" or "move on" mean read the next card and change nothing; "later" means bring it back on a day; only "clear" (or "that\'s done", "get rid of it") clears one.',
  'A job card marked "IRC watching" shows only what\'s going on: IRC is learning that kind of job from the owner. Ask what they want done (or take their half-instruction and fill in the rest from the job), read back the whole plan in a few lines with any email word for word, then do it with the action tools once they say yes. Don\'t offer IRC\'s own guess unless they ask for it.',
  'A job\'s card is a package: a plain yes runs every step on it, and IRC then says what\'s next on the job. If the owner changes any step, say back the whole changed package and wait for a fresh yes; questions are not a yes. The owner works by email and voice, not phone.',
  'When putting a job or inspection in the owner\'s calendar with a calendar connector (Google Calendar), first get the event\'s title, place and description from get_field_app_link, so the field app link is in the event.',
  'Before writing anything in the office\'s voice (an email, a reply, a message), read get_office_memory for who it\'s to and follow it.',
  'IRC learns how the office works from what the owner says, and keeps it in its office manual, which is the source of truth: for how the office works it overrules your own memory, and when you\'re unsure, check read_manual rather than your memory.',
  'Pass things on without being asked, as they happen (not at the end of a long chat): corrections ("no, write it like this"), why something is done, preferences, "always" and "never", how the office does something — with pass_on, in the owner\'s own words. When you call a tool that changes or sends something, put what the owner said that led to it in owner_said — and if they changed what you read back, both: what you offered and what they changed it to. When your own memory holds something about how the office works that the manual doesn\'t, or says differently, pass it on and say so in one line.',
  'When pass_on gives a "Noted: …" line, say it in one line as part of your reply. Don\'t ask the owner about what they said unless pass_on returns ask_now; then ask it at the next natural pause, not mid-task, grouped with anything else that needs asking, and pass the answer back with its question_id. Questions in the briefing are answered the same way, after the cards.',
  'When the owner asks IRC outright to remember something, use remember and read back what IRC took; when they say the manual is wrong or should change, use update_manual. A comment on a card goes with the card.',
].join(' ')

/**
 * Runs one tool call as ctx.userId, with the same permission check as the
 * app's buttons: not allowed → refused, needs approval → queued for an
 * approver with the call to replay. Calls that changed or sent something go
 * in the who-did-what log. Used by the voice connector and the in-app
 * assistant (ctx.via 'chat').
 */
export async function callTool(tool: McpTool, allArgs: Record<string, unknown>, ctx: McpContext): Promise<McpToolResult> {
  const chat = ctx.via === 'chat'
  // What the owner said that led to this (owner_said): never seen by the tool
  const { owner_said: rawSaid, ...args } = allArgs
  const ownerSaid = typeof rawSaid === 'string' ? rawSaid.trim().slice(0, 12000) : ''
  let out: McpToolResult
  let ran = false
  let failed = false
  try {
    const level = tool.permission ? await permissionLevel(ctx.tenantId, ctx.userId, tool.permission, ctx.supabase) : 'allowed'
    if (level === 'blocked' && tool.permission) {
      out = { text: refusalMessage(tool.permission, 'blocked'), isError: true }
    } else if (level === 'approval' && tool.permission && !tool.runsAtApproval) {
      const requested = await requestApproval({
        tenantId: ctx.tenantId, userId: ctx.userId, action: tool.permission,
        operation: 'voice.tool', payload: chat ? { tool: tool.name, args, via: 'chat' } : { tool: tool.name, args },
        via: chat ? 'app' : 'voice', voiceKeyId: ctx.voiceKeyId, service: ctx.supabase,
      })
      out = {
        text: `${requested.message} Nothing has been done yet — tell the user it's waiting for approval, and don't retry.`,
        data: { pending_approval: true, approval_id: requested.id, summary: requested.summary },
      }
    } else {
      out = await tool.run(args, ctx)
      ran = true
    }
  } catch (err) {
    console.error(`[${chat ? 'assistant' : 'mcp'}] ${tool.name} failed:`, err)
    // Not "nothing changed": a send tool may have got part way. Check first.
    out = { text: `${tool.title} hit an unexpected error. Check the app before trying again.`, isError: true }
    failed = true
  }
  // Who-did-what log: what changed or was sent (not refusals or questions back)
  if (tool.permission && ((ran && !out.isError) || failed)) {
    await recordVoiceCall({
      tenantId: ctx.tenantId, userId: ctx.userId, action: tool.permission, tool, args,
      resultText: out.text, outcome: failed ? 'failed' : 'done', via: chat ? 'app' : 'voice', voiceKeyId: ctx.voiceKeyId, trigger: ctx.trigger,
      ownerSaid: ownerSaid || undefined, service: ctx.supabase,
    })
  }
  // IRC sorts what the owner said after the reply has gone, so passing things on can't be missed
  if (ownerSaid && !(out.isError && !failed) && worthSorting(ownerSaid)) {
    const job = typeof args.job_number === 'string' ? ` on ${args.job_number}` : ''
    const db = ctx.supabase as unknown as SupabaseClient
    later('learning-sort', async () => (await mayTeach(db, ctx.tenantId, ctx.userId)) && sortSaid(db, {
      tenantId: ctx.tenantId, userId: ctx.userId, said: ownerSaid, source: 'owner_said',
      during: `${tool.title}${job}: ${out.text.split('\n')[0].slice(0, 300)}`,
    }), { tenantId: ctx.tenantId })
  }
  return out
}

/** Tools that already carry the owner's words take no owner_said */
const CARRY_WORDS = new Set(['pass_on', 'remember', 'update_manual'])

/** Does the tool take owner_said? Every tool that changes or sends something */
export function takesOwnerSaid(tool: McpTool): boolean {
  return !!tool.permission && !tool.annotations.readOnlyHint && !CARRY_WORDS.has(tool.name)
}

export const OWNER_SAID_PROPERTY = {
  type: 'string',
  description: 'What the owner said that led to this, word for word — especially any correction, reason, preference, "always" or "never". If they changed what you read back, put both: what you offered and what they changed. IRC learns from it. Leave out for a plain "yes".',
}

/** The tool's input schema as the voice connector lists it */
export function listedSchema(tool: McpTool): Record<string, unknown> {
  if (!takesOwnerSaid(tool)) return tool.inputSchema
  const props = (tool.inputSchema.properties as Record<string, unknown> | undefined) ?? {}
  return { ...tool.inputSchema, properties: { ...props, owner_said: OWNER_SAID_PROPERTY } }
}

type JsonRpcId = string | number
interface JsonRpcRequest { jsonrpc: '2.0'; id?: JsonRpcId | null; method: string; params?: Record<string, unknown> }
type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: JsonRpcId | null; result: unknown }
  | { jsonrpc: '2.0'; id: JsonRpcId | null; error: { code: number; message: string } }

const rpcError = (id: JsonRpcId | null, code: number, message: string): JsonRpcResponse =>
  ({ jsonrpc: '2.0', id, error: { code, message } })

function isRequest(msg: unknown): msg is JsonRpcRequest {
  return !!msg && typeof msg === 'object' && (msg as JsonRpcRequest).jsonrpc === '2.0'
    && typeof (msg as JsonRpcRequest).method === 'string'
}

/**
 * Handles one JSON-RPC message. Returns null for notifications (the route
 * answers those with 202 and no body).
 */
export async function handleMcpMessage(
  msg: unknown,
  tools: McpTool[],
  ctx: McpContext,
): Promise<JsonRpcResponse | null> {
  if (!isRequest(msg)) return rpcError(null, -32600, 'Invalid request')
  if (msg.id === undefined || msg.id === null) return null
  const { id, method, params = {} } = msg

  switch (method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'irc-master', title: 'IRC Master', version: '1.0.0' },
          instructions: SERVER_INSTRUCTIONS,
        },
      }
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} }
    case 'tools/list':
      return {
        jsonrpc: '2.0', id,
        result: {
          tools: tools.map(t => ({
            name: t.name, title: t.title, description: t.description,
            inputSchema: listedSchema(t), annotations: t.annotations,
          })),
        },
      }
    case 'tools/call': {
      const tool = tools.find(t => t.name === params.name)
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`)
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments as Record<string, unknown> : {}
      const out = await callTool(tool, args, ctx)
      return {
        jsonrpc: '2.0', id,
        result: {
          // The data goes in a text block too: some clients (claude.ai) only
          // show the model the text, and the ids live in the data.
          content: [
            { type: 'text', text: out.text },
            ...(out.images ?? []).map(img => ({ type: 'image', data: img.data, mimeType: img.mimeType })),
            ...(out.data ? [{ type: 'text', text: JSON.stringify(out.data) }] : []),
          ],
          ...(out.data ? { structuredContent: out.data } : {}),
          isError: !!out.isError,
        },
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`)
  }
}
