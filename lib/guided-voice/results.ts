// What came of one run of the voice test, and the score the owner sends back.
import type { AnswerValue } from './answers'
import { showAnswer } from './answers'
import { QUESTIONS } from './questions'

export type Result = {
  id: string
  value: AnswerValue | null
  how: 'voice' | 'tapped' | 'skipped'
  /** Times it had to ask again. */
  retries: number
  /** The first read-back was wrong and was put right. */
  corrected: boolean
  /** Marked on the results page: what it kept is not what was said. */
  wrong?: boolean
  /** What the phone heard each time, for finding out why it missed. */
  heard: string[]
  ms: number | null
  caught?: CaughtAt
  /** Fast mode: heard clearly enough to move on without reading it back. */
  sure?: boolean
  /** Tapped: while it was still asking, or how long it had been listening. */
  tapped?: string
}

export type Pace = 'fast' | 'full'
/** Where a wrong answer was noticed. */
export type CaughtAt = 'read-back' | 'next question' | 'end check'

export type Run = { at: string; place: string; pace?: Pace; seconds: number; results: Result[]; description?: { text: string; seconds: number }
  /** Picture size, and the lens used for the last photo. */
  camera?: string
  lens?: string
}

export const firstTime = (r: Result) => r.how === 'voice' && !r.retries && !r.corrected && !r.wrong

/** Spoken questions only: photos, the screen-only one and any tapped without speaking don't count as asked. */
export function score(run: Run) {
  const spoken = run.results.filter(r => {
    const q = QUESTIONS.find(x => x.id === r.id)
    return q?.step === 'answer' && !q.screenOnly && r.how !== 'skipped' && (r.how === 'voice' || r.heard.length > 0)
  })
  const tapped = run.results.filter(r => r.how === 'tapped' && QUESTIONS.some(q => q.id === r.id && q.step === 'answer' && !q.screenOnly))
  const times = spoken.flatMap(r => (r.ms === null ? [] : [r.ms]))
  return {
    asked: spoken.length,
    first: spoken.filter(firstTime).length,
    wrong: spoken.filter(r => r.wrong).length,
    tapped: tapped.length,
    ms: times.length ? Math.round(times.reduce((a, b) => a + b, 0) / times.length) : null,
  }
}

export function valueText(r: Result): string {
  const q = QUESTIONS.find(x => x.id === r.id)
  if (r.how === 'skipped' || r.value === null) return 'Skipped'
  return q?.step === 'answer' ? showAnswer(q.kind, r.value) : 'Photo taken'
}

/** Plain text to paste back into the chat. */
export function report(run: Run, device: string): string {
  const s = score(run)
  const lines = [
    `Voice test, ${run.place}, ${run.pace ?? 'full'}: ${s.first} of ${s.asked} spoken answers right first time, ${s.wrong} kept wrong, ${s.tapped} answers tapped`,
    `${Math.floor(run.seconds / 60)} min ${run.seconds % 60} s${s.ms === null ? '' : `, ${s.ms} ms to understand each answer`}`,
    device,
    '',
    ...(run.camera ? [`camera: ${run.camera}, lens: ${run.lens ?? 'no photo taken'}`] : []),
    ...run.results.map(r => `${r.id}: ${valueText(r)} [${r.how}${r.tapped ? ` ${r.tapped}` : ''}${r.retries ? `, asked again ${r.retries}x` : ''}${r.corrected ? `, corrected${r.caught ? ` at ${r.caught}` : ''}` : ''}${r.sure ? ', not read back' : ''}${r.wrong ? ', WRONG' : ''}] heard: ${r.heard.join(' / ') || '-'}`),
  ]
  if (run.description) lines.push('', `Description (${run.description.seconds} s), rough: ${run.description.text || '-'}`)
  return lines.join('\n')
}
