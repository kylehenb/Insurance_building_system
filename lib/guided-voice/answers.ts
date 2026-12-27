// What someone might say to each kind of question, and what it means. Offline,
// the phone picks the best match from these instead of writing down free
// speech: far more reliable for one-word answers and measurements.

export type AnswerValue = string | number
export type Phrase = { say: string; value: AnswerValue }
export type Command = 'back' | 'repeat' | 'skip' | 'quiet' | 'no'

export type AnswerKind =
  | { type: 'metres'; min: number; max: number }
  | { type: 'millimetres'; min: number; max: number }
  | { type: 'percent' }
  | { type: 'choice'; options: { value: string; label: string; say: string[] }[] }

const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']

const under100 = (n: number): string => (n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : ''))

/** The ways a whole number up to 9,999 is said on site. */
export function sayWhole(n: number): string[] {
  if (n < 100) return [under100(n)]
  if (n < 1000) {
    const h = ONES[Math.floor(n / 100)]
    const rest = n % 100
    if (!rest) return n === 100 ? ['one hundred', 'a hundred'] : [`${h} hundred`]
    const out = [`${h} hundred and ${under100(rest)}`, `${h} hundred ${under100(rest)}`]
    if (rest >= 10) out.push(`${h} ${under100(rest)}`)
    return out
  }
  const th = ONES[Math.floor(n / 1000)]
  const rest = n % 1000
  const out = rest ? sayWhole(rest).filter(s => rest < 100 || s.includes('hundred')).flatMap(s => (rest < 100 ? [`${th} thousand and ${s}`] : [`${th} thousand ${s}`])) : [`${th} thousand`]
  if (rest % 100 === 0 && rest) out.push(`${under100(n / 100)} hundred`)
  return out
}

/** How "metres" and "millimetres" come out of the speech model in real voices
 * (the first iPhone test): after a number, they mean the unit. */
const METRES_HEARD = ['meters', 'meres', 'minutes', 'mes', 'mas']
/** "Two metres" run together (the second iPhone test). */
const WHOLE_HEARD: Record<number, string[]> = { 2: ['tomatoes', 'to meters', 'to meres'], 4: ['for meters', 'for meres'] }
const MM_HEARD = ['mil', 'mill', 'millimeters', 'mill minutes', 'mill meres', 'minute mes']

function metrePhrases(min: number, max: number, precise: boolean): Phrase[] {
  const out: Phrase[] = []
  const add = (say: string, cm: number) => out.push({ say, value: cm / 100 })
  for (let cm = Math.round(min * 100); cm <= Math.round(max * 100); cm++) {
    const whole = Math.floor(cm / 100)
    const part = cm % 100
    const w = ONES[whole] ?? under100(whole)
    if (!part) {
      for (const u of METRES_HEARD) add(`${w} ${u}`, cm)
      for (const s of WHOLE_HEARD[whole] ?? []) add(s, cm)
      if (whole === 1) for (const s of ['a meter', 'one meter']) add(s, cm)
      if (precise) add(w, cm)
      continue
    }
    const digits = part % 10 ? `${ONES[Math.floor(part / 10)]} ${ONES[part % 10]}` : ONES[part / 10]
    const starts = whole ? [w] : ['zero', 'point']
    for (const s of starts) {
      const lead = s === 'point' ? 'point' : `${s} point`
      add(`${lead} ${digits}`, cm)
      for (const u of METRES_HEARD) add(`${lead} ${digits} ${u}`, cm)
      if (part > 10 && part % 10) add(`${lead} ${under100(part)}`, cm)
    }
    if (whole && part >= 10) {
      add(`${w} meters ${under100(part)}`, cm)
      if (whole === 1) add(`a meter ${under100(part)}`, cm)
      if (precise) add(`${w} ${under100(part)}`, cm)
    }
    if (part === 50) {
      if (whole) for (const s of [' meters', '']) add(`${w} and a half${s}`, cm)
      else add('half a meter', cm)
    }
  }
  return out
}

function numberPhrases(kind: AnswerKind): Phrase[] {
  if (kind.type === 'metres') {
    const out = metrePhrases(kind.min, kind.max, true)
    // Tape read in millimetres: "three thousand six hundred", "twenty seven hundred"
    for (let mm = Math.ceil((kind.min * 1000) / 10) * 10; mm <= kind.max * 1000 && mm < 10000; mm += 10) {
      for (const s of sayWhole(mm)) {
        if (mm < 1000 && !s.includes('hundred')) continue
        out.push({ say: s, value: mm / 1000 })
        if (mm % 50 === 0) out.push(...MM_HEARD.map(u => ({ say: `${s} ${u}`, value: mm / 1000 })))
      }
    }
    return out
  }
  if (kind.type === 'millimetres') {
    const out: Phrase[] = []
    for (let mm = kind.min; mm <= kind.max; mm += mm < 200 ? 1 : 5) {
      for (const s of sayWhole(mm)) out.push({ say: s, value: mm }, ...MM_HEARD.map(u => ({ say: `${s} ${u}`, value: mm })))
      if (mm % 10 === 0 && mm < 1000) out.push({ say: `${under100(mm / 10 < 100 ? mm / 10 : 0)} centimeters`, value: mm })
    }
    if (kind.max >= 300) {
      for (const p of metrePhrases(Math.max(0.3, kind.min / 1000), kind.max / 1000, false)) {
        if (/ meters?\b/.test(p.say)) out.push({ say: p.say, value: Math.round((p.value as number) * 1000) })
      }
    }
    return out
  }
  const out: Phrase[] = []
  for (let n = 0; n <= 100; n++) for (const s of sayWhole(n)) out.push({ say: s, value: n }, { say: `${s} percent`, value: n })
  return out
}

const COMMANDS: [Command, string[]][] = [
  ['back', ['go back', 'back one']],
  ['repeat', ['repeat', 'say that again', 'repeat that', 'say again', 'what was that']],
  ['skip', ['skip', 'skip that', 'skip this one', 'next question']],
  ['quiet', ['quiet', 'quiet mode', 'go quiet']],
]

export const commandValue = (c: Command) => `command:${c}`
export const asCommand = (v: AnswerValue): Command | null => (typeof v === 'string' && v.startsWith('command:') ? (v.slice(8) as Command) : null)

export function answerPhrases(kind: AnswerKind): Phrase[] {
  return kind.type === 'choice' ? kind.options.flatMap(o => o.say.map(say => ({ say, value: o.value }))) : numberPhrases(kind)
}

export function commandPhrases(): Phrase[] {
  return COMMANDS.flatMap(([c, says]) => says.map(say => ({ say, value: commandValue(c) })))
}

/** After the answer is read back: "no", or "no, three point nine". */
export function correctionPhrases(kind: AnswerKind): Phrase[] {
  const bare = [
    ...['no', 'nah', 'wrong', "that's wrong", 'not right', "that's not right"].map(say => ({ say, value: commandValue('no') })),
    ...['go back'].map(say => ({ say, value: commandValue('back') })),
    ...['yes', 'yeah', 'yep', 'correct', "that's right"].map(say => ({ say, value: 'keep' })),
  ]
  return [...bare, ...answerPhrases(kind).map(p => ({ say: `no ${p.say}`, value: p.value }))]
}

const FIX = 'fix:'
/** Fast mode: the last answer can still be put right during the next question.
 * A bare "no" may be the answer to that question, so it takes "that's wrong". */
export function earlierPhrases(kind: AnswerKind): Phrase[] {
  return [
    ...['wrong', "that's wrong", 'no wrong', "no that's wrong", "that's not right"].map(say => ({ say, value: FIX })),
    ...answerPhrases(kind).map(p => ({ say: `no ${p.say}`, value: `${FIX}${p.value}` })),
  ]
}

/** What the last answer should have been, null when it was only called wrong. */
export function asFix(kind: AnswerKind, v: AnswerValue): { value: AnswerValue | null } | null {
  if (typeof v !== 'string' || !v.startsWith(FIX)) return null
  const rest = v.slice(FIX.length)
  return { value: !rest ? null : kind.type === 'choice' ? rest : Number(rest) }
}

/** On screen, and on the results page. */
export function showAnswer(kind: AnswerKind, value: AnswerValue): string {
  if (kind.type === 'metres') return `${Number(value).toFixed(2).replace(/0$/, '')} m`
  if (kind.type === 'millimetres') return `${value} mm`
  if (kind.type === 'percent') return `${value}%`
  return kind.options.find(o => o.value === value)?.label ?? String(value)
}
