import { createServiceClient } from '@/lib/supabase/server'
import type { McpContext } from '@/lib/mcp/server'
import { VOICE_KEY_PREFIX, findVoiceKey } from '@/lib/voice-keys/keys'

// The voice connector is added in claude.ai with "No sign-in" and a request
// header carrying a key: Authorization: Bearer <key>. A header (unlike a
// secret in the URL) stays out of request logs.
//
// Only personal keys (irc_vk_…, Settings → Voice connector) are accepted. Each
// acts as the person who made it, with their permissions, and revoking one
// stops it at once. The old shared key (MCP_CONNECTOR_SECRET acting as
// MCP_USER_ID) was retired: it couldn't be revoked without a redeploy, and
// anyone holding it acted as the owner.

/** The key from "Authorization: Bearer <key>" — also "Bearer<key>", "Bearer: <key>" or a bare "<key>". */
export function keyFromAuthorization(header: string | null): string {
  return (header ?? '').trim().replace(/^Bearer[\s:]*/i, '').trim()
}

/**
 * The connector's context for a request, or null when the key is missing,
 * unknown or revoked (the route answers 401 either way). The reason is
 * logged, never the key.
 */
export async function mcpContextFor(authorization: string | null): Promise<McpContext | null> {
  const key = keyFromAuthorization(authorization)
  if (!key) {
    console.warn('[mcp] request without an Authorization header')
    return null
  }
  if (!key.startsWith(VOICE_KEY_PREFIX)) {
    console.warn('[mcp] not a personal voice key (the shared MCP_CONNECTOR_SECRET is no longer accepted)')
    return null
  }
  const supabase = createServiceClient()
  const found = await findVoiceKey(key, supabase)
  if (!found) {
    console.warn('[mcp] unknown or revoked personal key')
    return null
  }
  return { supabase, tenantId: found.tenantId, userId: found.userId, voiceKeyId: found.id }
}
