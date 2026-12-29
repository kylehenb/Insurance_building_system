import { GoogleGenAI, Modality, Behavior, type LiveConnectConfig, type ProactivityConfig } from '@google/genai'
import { NextRequest, NextResponse } from 'next/server'
import { PRACTICE } from '@/lib/guided-inspection/job'
import { LIVE_TOOLS, livePrompt } from '@/lib/guided-inspection/live'
import { DAILY_LIMIT, passcodeOk } from '@/lib/guided-inspection/live-access'
import { australianVoices, FALLBACK_VOICE } from '@/lib/guided-inspection/live-voices'
import { recordAiCall, trackAi } from '@/lib/health/ai-usage'
import { logError } from '@/lib/health/errors'
import { healthDb } from '@/lib/health/db'
import { liveCostUsd, type LiveTokens } from '@/lib/health/pricing'

export const dynamic = 'force-dynamic'

// Newest first: the first one this key can use is used
const MODELS = ['gemini-live-1', 'gemini-4-live']
const FEATURE = 'guided-live'

/** Google closes a line after about an hour. The call then reconnects with a new pass. */
const PASS_MINUTES = 60

/** plain: only settings that have worked on a real call, for when the full ones were refused. */
const config = (plain: boolean, voice: string, handle?: string): LiveConnectConfig => ({
  sessionResumption: handle ? { handle } : {},
  responseModalities: [Modality.AUDIO],
  systemInstruction: livePrompt(PRACTICE),
  // proactiveVideo: it speaks up about what it sees, without being asked
  proactivity: { proactiveAudio: true, proactiveVideo: true } as ProactivityConfig,
  speechConfig: {
    voiceConfig: { prebuiltVoiceConfig: { voiceName: plain ? FALLBACK_VOICE : voice } },
    // Without it, Google speaks with an American accent whatever the prompt says
    ...(plain ? {} : { languageCode: 'en-AU' }),
  },
  tools: [{
    functionDeclarations: LIVE_TOOLS.map(t => ({
      name: t.name, description: t.description, behavior: Behavior.NON_BLOCKING,
      parameters: { type: 'OBJECT', properties: t.properties, required: [...t.required] } as never,
    })),
  }],
  outputAudioTranscription: {},
  // Everything known is in the app's checklist, so the AI needs only the last
  // few minutes. A short memory also keeps the cost down: it's paid for each turn.
  contextWindowCompression: { triggerTokens: '25000', slidingWindow: { targetTokens: '8000' } },
})

/**
 * A live AI call for the practice job, for whoever has the trial passcode.
 * POST {action:'start'}: a one-use pass that lets the phone talk to Google
 * directly. The key itself never leaves the server.
 * POST {action:'voices'}: the voices to choose from.
 * POST {action:'ended'}: what the call used, for the AI costs.
 */
export async function POST(req: NextRequest) {
  const body = (await req.json().catch(() => null)) as { action?: string; passcode?: unknown; model?: unknown; plain?: unknown; handle?: unknown; voice?: unknown; usage?: Record<string, unknown>; seconds?: unknown; error?: unknown } | null
  if (!passcodeOk(body?.passcode)) return NextResponse.json({ error: 'That passcode isn’t right.' }, { status: 401 })

  if (body?.action === 'ended') {
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(0, Math.round(v)), 50_000_000) : 0)
    const model = MODELS.find(m => m === body.model) ?? MODELS[0]
    const error = typeof body.error === 'string' ? body.error.slice(0, 500) : null
    const split = (v: unknown): LiveTokens => { const x = (v ?? {}) as Record<string, unknown>; return { sound: n(x.sound), picture: n(x.picture), text: n(x.text) } }
    const used = { input: split(body.usage?.input), output: split(body.usage?.output), cached: split(body.usage?.cached) }
    const total = (t: LiveTokens) => t.sound + t.picture + t.text
    await recordAiCall({
      meta: { feature: FEATURE, provider: 'google', model }, model, durationMs: n(body.seconds) * 1000, ok: !error, error, costUsd: liveCostUsd(model, used),
      tokens: { input: total(used.input), output: total(used.output), cacheRead: total(used.cached), cacheWrite: 0 },
    })
    return NextResponse.json({ ok: true })
  }

  const apiKey = process.env.GEMINI_API_KEY
  if (!apiKey) return NextResponse.json({ error: 'The live AI isn’t set up on this copy of the site.' }, { status: 503 })

  if (body?.action === 'voices') return NextResponse.json({ voices: await australianVoices(apiKey) })

  const db = healthDb()
  if (!db) return NextResponse.json({ error: 'The live AI isn’t set up on this copy of the site.' }, { status: 503 })
  const { count, error: countError } = await db
    .from('ai_calls').select('id', { count: 'exact', head: true })
    .eq('feature', `${FEATURE}-pass`).gte('created_at', new Date(Date.now() - 86_400_000).toISOString())
  if (countError) {
    await logError(FEATURE, countError)
    return NextResponse.json({ error: 'The live AI can’t start right now. Try again in a minute.' }, { status: 503 })
  }
  if ((count ?? 0) >= DAILY_LIMIT) return NextResponse.json({ error: 'That’s all the live calls for today. It opens again tomorrow.' }, { status: 429 })

  try {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } })
    let model: string | null = null
    for (const m of MODELS) if (!model && await ai.models.get({ model: m }).then(() => true, () => false)) model = m
    if (!model) throw new Error(`None of ${MODELS.join(', ')} is available to this key`)
    const voices = await australianVoices(apiKey)
    const voice = voices.find(v => v.id === body?.voice)?.id ?? voices[0]?.id ?? FALLBACK_VOICE
    const at = Date.now()
    const pass = await trackAi({ feature: `${FEATURE}-pass`, provider: 'google', model }, () => ai.authTokens.create({
      config: {
        uses: 1,
        newSessionExpireTime: new Date(at + 2 * 60_000).toISOString(),
        expireTime: new Date(at + PASS_MINUTES * 60_000).toISOString(),
        liveConnectConstraints: { model: model!, config: config(body?.plain === true, voice, typeof body?.handle === 'string' ? body.handle.slice(0, 10_000) : undefined) },
      },
    }))
    return NextResponse.json({ pass: pass.name, model }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    await logError(FEATURE, err)
    return NextResponse.json({ error: 'The live AI didn’t answer. Try again in a minute.' }, { status: 502 })
  }
}
