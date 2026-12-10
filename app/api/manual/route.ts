import { NextRequest, NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { sessionUser, unauthorized } from '@/lib/auth/session'
import { permissionDenied } from '@/lib/permissions/http'
import { permissionLevel } from '@/lib/permissions/resolve'
import { createServiceClient } from '@/lib/supabase/server'
import { recordActivity } from '@/lib/activity/log'
import { debrief, MAX_SAID, OFFICE } from '@/lib/learning/debrief'
import { getPage, isManualPath, listPages, pageHistory } from '@/lib/manual/pages'
import { MANUAL_MARK, manualMark, unmergedLessons } from '@/lib/manual/read'
import { writeManual } from '@/lib/manual/writer'

export const dynamic = 'force-dynamic'
// Writing the first draft reads 3 months and takes a few minutes
export const maxDuration = 300

// Settings → Office manual (tech spec §27).
//
// GET  /api/manual?path=     the pages, one page in full with its history (or
//                            the latest changes across the manual), what's
//                            been taught since it was written, the last run
// POST { action: 'write' }   write it now: the first draft, or merge what's
//                            new (settings.edit) — otherwise it's done nightly
// POST { action: 'tell', path, said }
//                            "this is wrong / has changed": taken away like
//                            anything the owner tells IRC (actions.review),
//                            used at once and worked into the page overnight
//
// Reading needs "Read the office manual" (manual.view, admins by default).
// Nobody edits a page by hand.

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')

export async function GET(req: NextRequest): Promise<NextResponse> {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const denied = await permissionDenied(me.tenantId, me.userId, 'manual.view')
  if (denied) return denied
  const db = createServiceClient() as unknown as SupabaseClient
  const path = str(req.nextUrl.searchParams.get('path'))
  try {
    const [pages, page, history, mark, run, canWrite, canTell] = await Promise.all([
      listPages(db, me.tenantId),
      path ? getPage(db, me.tenantId, path) : Promise.resolve(null),
      pageHistory(db, me.tenantId, { path: path || undefined, limit: path ? 20 : 30 }),
      manualMark(db, me.tenantId),
      db.from('learning_reviews').select('ran_at, summary').eq('tenant_id', me.tenantId).eq('feature', MANUAL_MARK).maybeSingle(),
      permissionLevel(me.tenantId, me.userId, 'settings.edit', db as never),
      permissionLevel(me.tenantId, me.userId, 'actions.review', db as never),
    ])
    if (path && !page) return NextResponse.json({ error: 'No such page' }, { status: 404 })
    const since = pages.length ? await unmergedLessons(db, me.tenantId, mark) : []
    return NextResponse.json({
      pages: pages.map(p => ({ path: p.path, title: p.title, version: p.version, updated_at: p.updated_at, updated_by: p.updated_by })),
      page, history, taughtSince: since,
      lastRun: (run.data as { ran_at: string; summary: unknown } | null) ?? null,
      canWrite: canWrite === 'allowed', canTell: canTell === 'allowed',
    })
  } catch (err) {
    console.error('[manual] page data failed:', err)
    return NextResponse.json({ error: 'Could not load the office manual' }, { status: 500 })
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const me = await sessionUser()
  if (!me) return unauthorized()
  const body = await req.json().catch(() => null) as { action?: unknown; path?: unknown; said?: unknown } | null
  const db = createServiceClient() as unknown as SupabaseClient

  if (body?.action === 'write') {
    const denied = await permissionDenied(me.tenantId, me.userId, 'settings.edit')
    if (denied) return denied
    if (!process.env.ANTHROPIC_API_KEY) return NextResponse.json({ error: 'The AI isn\'t set up' }, { status: 503 })
    try {
      const result = await writeManual(db, { tenantId: me.tenantId })
      if (result.mode !== 'skipped') {
        await recordActivity({
          tenantId: me.tenantId, userId: me.userId, action: 'settings.edit', via: 'app', event: 'manual.write',
          summary: result.mode === 'seed' ? `Had IRC write the office manual (${result.changed.length} pages)` : `Had IRC bring the office manual up to date (${result.changed.length} page${result.changed.length === 1 ? '' : 's'} changed)`,
          facts: { mode: result.mode, changed: result.changed },
        })
      }
      return NextResponse.json(result)
    } catch (err) {
      console.error('[manual] write failed:', err)
      return NextResponse.json({ error: err instanceof Error ? err.message : 'Could not write the manual' }, { status: 502 })
    }
  }

  if (body?.action === 'tell') {
    const denied = await permissionDenied(me.tenantId, me.userId, 'manual.view') ?? await permissionDenied(me.tenantId, me.userId, 'actions.review')
    if (denied) return denied
    const said = str(body.said).slice(0, MAX_SAID)
    const path = str(body.path)
    if (!said) return NextResponse.json({ error: 'Say what\'s wrong or has changed' }, { status: 400 })
    if (path && !isManualPath(path)) return NextResponse.json({ error: 'No such page' }, { status: 404 })
    const page = path ? await getPage(db, me.tenantId, path) : null
    const points = await debrief(db, {
      tenantId: me.tenantId, userId: me.userId, feature: OFFICE, said,
      situation: { kind: 'manual', page: page?.path ?? null },
      situationText: page ? `The office manual's page "${page.title}"` : 'The office manual',
      happened: page ? `The owner read the office manual's page "${page.title}", which says:\n${page.body.slice(0, 3000)}` : 'The owner read the office manual.',
      recordEvent: { kind: 'manual' },
    })
    return NextResponse.json({ takeaways: points })
  }

  return NextResponse.json({ error: 'Unknown action' }, { status: 400 })
}
