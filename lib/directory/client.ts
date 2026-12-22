import type { BusinessKind } from '@/lib/directory/businesses'

// For the Trades and Clients pages: saving through /api/directory. Each
// returns the message to show when it didn't save, or null when it did.

async function send(url: string, method: string, body?: unknown): Promise<{ error: string | null; code?: string; warnings?: string[] }> {
  try {
    const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    const json = await res.json().catch(() => ({}))
    return res.ok ? { error: null, warnings: json.warnings } : { error: json.error ?? 'It couldn\'t be saved.', code: json.code }
  } catch {
    return { error: 'It couldn\'t be saved — check your connection.' }
  }
}

/** Adds (no id) or changes a business; asks first when it looks like one that's already there */
export async function saveBusiness(kind: BusinessKind, id: string | null, values: Record<string, unknown>): Promise<string | null> {
  if (id) {
    const { error, warnings } = await send(`/api/directory/${kind}/${id}`, 'PATCH', { values })
    if (!error && warnings?.length) alert(warnings.join('\n\n'))
    return error
  }
  const first = await send(`/api/directory/${kind}`, 'POST', { values })
  if (first.code !== 'duplicate' || !confirm(`${first.error}. Add this one anyway?`)) return first.error
  return (await send(`/api/directory/${kind}`, 'POST', { values, allowDuplicate: true })).error
}

export async function removeBusiness(kind: BusinessKind, id: string): Promise<string | null> {
  return (await send(`/api/directory/${kind}/${id}`, 'DELETE')).error
}
