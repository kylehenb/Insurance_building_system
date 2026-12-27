// What the app says. Every line is recorded beforehand (public/voice-test/v2/
// voice.bin, made by scripts/voice-test/make-voice.py) so it works with no
// signal; read-backs join two or three recordings.
import type { AnswerKind, AnswerValue } from './answers'
import { sayWhole } from './answers'
import { QUESTIONS } from './questions'

export const LINES = {
  sorry: "Sorry, I didn't catch that.",
  again: 'Say it once more.',
  tap: 'Tap the answer on the screen, and we will keep going.',
  whatIsIt: 'Okay, what should it be?',
  right: 'Is that right?',
  gotPhoto: 'Got it.',
  finished: 'All done. Thanks. Have a look at the results on the screen.',
  onScreen: 'The next question is on your screen.',
  noted: 'Saved.',
  check: 'Check your answers on the screen.',
}

const whole = (n: number) => sayWhole(n)[0]
const digitsAfter = (part: number) => (part % 10 ? `${whole(Math.floor(part / 10))} ${whole(part % 10)}` : whole(part / 10))
const cap = (s: string) => s[0].toUpperCase() + s.slice(1)

/** The recordings to play, in order, to read an answer back. */
export function readBack(kind: AnswerKind, value: AnswerValue): string[] {
  if (kind.type === 'choice') return [`${kind.options.find(o => o.value === value)?.label ?? value}.`]
  const n = Number(value)
  if (kind.type === 'percent') return [`${cap(whole(n))} percent.`]
  if (kind.type === 'metres') {
    const cm = Math.round(n * 100)
    const m = Math.floor(cm / 100)
    if (cm % 100 === 0) return [m === 1 ? 'One metre.' : `${cap(whole(m))} metres.`]
    return [`${cap(whole(m))} point`, `${digitsAfter(cm % 100)} metres.`]
  }
  const out: string[] = []
  let rest = n
  if (rest >= 1000) {
    const th = Math.floor(rest / 1000)
    rest %= 1000
    if (!rest) return [`${cap(whole(th))} thousand millimetres.`]
    out.push(`${cap(whole(th))} thousand`)
  }
  if (rest >= 100) {
    const h = Math.floor(rest / 100)
    rest %= 100
    if (!rest) return [...out, `${whole(h)} hundred millimetres.`]
    out.push(`${whole(h)} hundred and`)
  }
  return [...out, `${whole(rest)} millimetres.`]
}

/** Everything that needs recording. */
export function allLines(): string[] {
  const lines = new Set<string>(Object.values(LINES))
  for (const q of QUESTIONS) {
    lines.add(q.ask)
    if (q.again) lines.add(q.again)
    if (q.short) lines.add(q.short)
    if (q.step !== 'answer') continue
    const k = q.kind
    if (k.type === 'choice') for (const o of k.options) readBack(k, o.value).forEach(l => lines.add(l))
    else {
      const [from, to, step] = k.type === 'metres' ? [k.min, k.max, 0.01] : k.type === 'millimetres' ? [k.min, k.max, 1] : [0, 100, 1]
      for (let i = 0; from + i * step <= to + 1e-9; i++) readBack(k, Math.round((from + i * step) * 100) / 100).forEach(l => lines.add(l))
    }
  }
  return [...lines]
}
