import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { answerPhrases, asFix, commandPhrases, earlierPhrases, correctionPhrases, sayWhole, showAnswer, type AnswerKind } from '../answers'
import { CHUNK, Resampler, Segmenter } from '../audio'
import { isSure, matchPhrases, missedNumbers, WordPieces } from '../match'
import { DOWNLOADS, VOICE_FILES } from '../protocol'
import { PHOTO_WORDS, QUESTIONS, questionsFor } from '../questions'
import { report, score, type Run } from '../results'
import { allLines, readBack } from '../speech'

const file = (f: string) => path.join(process.cwd(), 'public', VOICE_FILES, f)
const wp = new WordPieces(readFileSync(file('word-pieces.txt'), 'utf8'))
const METRES: AnswerKind = { type: 'metres', min: 0.5, max: 12 }
const MM: AnswerKind = { type: 'millimetres', min: 10, max: 3000 }

/** Model output for someone saying these pieces, each followed by a silence. */
function spoken(pieces: string[]) {
  const V = wp.pieces.length
  const ids = pieces.flatMap(p => [wp.pieces.indexOf(p), wp.blank])
  expect(ids).not.toContain(-1)
  const out = new Float32Array((ids.length + 2) * V).fill(-12)
  ;[wp.blank, ...ids, wp.blank].forEach((id, t) => { out[t * V + id] = -0.01 })
  return { out, frames: ids.length + 2 }
}
const hear = (pieces: string[], phrases: ReturnType<typeof answerPhrases>) => {
  const { out, frames } = spoken(pieces)
  return matchPhrases(out, frames, wp, wp.grammar(phrases))
}

const means = (kind: AnswerKind, say: string) => [...new Set(answerPhrases(kind).filter(p => p.say === say).map(p => p.value))]

describe('what an answer means', () => {
  it('reads a length however a tape is called out', () => {
    for (const [say, value] of [['three point six', 3.6], ['three point six two', 3.62], ['three meters sixty', 3.6], ['three thousand six hundred', 3.6], ['twenty seven hundred', 2.7], ['nine hundred mil', 0.9], ['two and a half meters', 2.5], ['four', 4]] as const) {
      expect(means(METRES, say), say).toEqual([value])
    }
  })
  it('reads a height in millimetres, even when given in metres', () => {
    for (const [say, value] of [['six hundred', 600], ['one fifty', 150], ['sixty seven', 67], ['half a meter', 500], ['one point two meters', 1200], ['sixty centimeters', 600]] as const) {
      expect(means(MM, say), say).toEqual([value])
    }
  })
  it('gives no phrase two meanings, in any question', () => {
    for (const q of QUESTIONS) {
      if (q.step !== 'answer') continue
      const seen = new Map<string, unknown>()
      for (const p of [...answerPhrases(q.kind), ...commandPhrases()]) {
        if (seen.has(p.say)) expect(seen.get(p.say), `${q.id}: ${p.say}`).toBe(p.value)
        seen.set(p.say, p.value)
      }
    }
  })
  it('says whole numbers', () => {
    expect(sayWhole(350)).toContain('three fifty')
    expect(sayWhole(2700)).toEqual(['two thousand seven hundred', 'twenty seven hundred'])
  })
  it('shows them with units', () => {
    expect(showAnswer(METRES, 3.6)).toBe('3.6 m')
    expect(showAnswer(METRES, 3.62)).toBe('3.62 m')
    expect(showAnswer(MM, 600)).toBe('600 mm')
  })
})

describe('matching', () => {
  it('takes a clear answer', () => {
    expect(hear(['▁three', '▁po', 'in', 't', '▁six'], answerPhrases(METRES))).toMatchObject({ result: 'clear', value: 3.6 })
  })
  it('takes the answer from the words around it', () => {
    expect(hear(['▁it', "'", 's', '▁three', '▁po', 'in', 't', '▁six'], answerPhrases(METRES)).value).toBe(3.6)
  })
  it('takes a full sentence, with the unit misheard (first iPhone test)', () => {
    expect(hear(['▁it', "'", 's', '▁about', '▁three', '▁po', 'in', 't', '▁five', '▁me', 're', 's'], answerPhrases(METRES))).toMatchObject({ result: 'clear', value: 3.5 })
  })
  it('does not take "three point" as three', () => {
    expect(hear(['▁three', '▁po', 'in', 't'], answerPhrases(METRES)).result).not.toBe('clear')
    expect(missedNumbers('about four hundred meres', 'four hundred meters')).toBe(false)
  })
  it('hears a correction', () => {
    expect(hear(['▁no', '▁three', '▁po', 'in', 't', '▁nine'], correctionPhrases(METRES))).toMatchObject({ result: 'clear', value: 3.9 })
    expect(hear(['▁no'], correctionPhrases(METRES)).value).toBe('command:no')
  })
  it('asks again for anything else', () => {
    expect(hear(['▁can', '▁you', '▁make', '▁that'], answerPhrases(METRES)).result).not.toBe('clear')
    const V = wp.pieces.length
    const silence = new Float32Array(20 * V).fill(-12)
    for (let t = 0; t < 20; t++) silence[t * V + wp.blank] = -0.01
    expect(matchPhrases(silence, 20, wp, wp.grammar(answerPhrases(METRES))).result).toBe('unclear')
  })
  it('puts the last answer right during the next question (fast mode)', () => {
    const both = [...answerPhrases(METRES), ...earlierPhrases(METRES)]
    expect(asFix(METRES, hear(['▁no', '▁three', '▁po', 'in', 't', '▁nine'], both).value!)).toEqual({ value: 3.9 })
    expect(hear(['▁three', '▁po', 'in', 't', '▁nine'], both).value).toBe(3.9)
    expect(asFix(METRES, 'fix:')).toEqual({ value: null })
    expect(asFix(METRES, 3.9)).toBeNull()
  })
  it('always reads back what is easily confused, like fifteen and fifty', () => {
    const h = { result: 'clear', value: 1, alternative: null, raw: '', fit: 0, overall: 0, gap: 9 } as const
    expect(isSure({ ...h, say: 'three point six' })).toBe(true)
    expect(isSure({ ...h, say: 'ninety three' })).toBe(true)
    expect(isSure({ ...h, say: 'three hundred and fifteen mil' })).toBe(false)
    expect(isSure({ ...h, say: 'fifty' })).toBe(false)
    expect(isSure({ ...h, say: 'three point six', gap: 3 })).toBe(false)
  })
  it('can spell every phrase', () => {
    for (const q of QUESTIONS) if (q.step === 'answer') expect(wp.grammar(answerPhrases(q.kind)).arcFrom.length).toBeGreaterThan(0)
    expect(wp.grammar(PHOTO_WORDS).ends).toHaveLength(PHOTO_WORDS.length)
  })
})

describe('sound', () => {
  it('changes 48 kHz to 16 kHz without losing the tone, in uneven pieces', () => {
    const r = new Resampler(48000)
    const x = Float32Array.from({ length: 48000 }, (_, i) => Math.sin((2 * Math.PI * 440 * i) / 48000))
    const out: number[] = []
    for (let i = 0; i < x.length; i += 2047) out.push(...r.push(x.subarray(i, i + 2047)))
    expect(Math.abs(out.length - 16000)).toBeLessThan(40)
    const mid = out.slice(4000, 12000)
    expect(Math.sqrt(mid.reduce((a, b) => a + b * b, 0) / mid.length)).toBeCloseTo(Math.SQRT1_2, 1)
    let crossings = 0
    for (let i = 1; i < mid.length; i++) if (mid[i - 1] < 0 && mid[i] >= 0) crossings++
    expect(Math.abs(crossings - 220)).toBeLessThanOrEqual(1)
  })
  it('keeps "three… point six" together and ignores a bump', () => {
    const s = new Segmenter()
    const run = (voices: number[]) => voices.map(v => s.push(new Float32Array(CHUNK), v)?.type).filter(Boolean)
    const n = (count: number, v: number) => Array<number>(count).fill(v)
    expect(run([...n(5, 0), ...n(1, 0.9), ...n(40, 0)])).toEqual([])
    expect(run([...n(10, 0.9), ...n(12, 0), ...n(10, 0.9), ...n(40, 0)])).toEqual(['start', 'end'])
  })
})

describe('files on the phone', () => {
  it('has a recording for every line and every read-back', () => {
    const index = JSON.parse(readFileSync(file('voice.json'), 'utf8')) as Record<string, [number, number]>
    expect(allLines().filter(l => !index[l])).toEqual([])
    expect(readBack(METRES, 3.62)).toEqual(['Three point', 'six two metres.'])
    expect(readBack(MM, 1250)).toEqual(['One thousand', 'two hundred and', 'fifty millimetres.'])
  })
  it('has every file it downloads', () => {
    for (const f of DOWNLOADS) expect(statSync(file(f)).size, f).toBeGreaterThan(0)
  })
})

describe('the test itself', () => {
  it('skips the damage questions when nothing is wet', () => {
    expect(questionsFor({ wet: 'no' }).some(q => q.onlyIfWet)).toBe(false)
    expect(questionsFor({ wet: 'yes' })).toHaveLength(QUESTIONS.length)
  })
  it('scores only spoken questions', () => {
    const r = { value: 3.6, how: 'voice', retries: 0, corrected: false, heard: ['three point six'], ms: 100 } as const
    const run: Run = {
      at: '', place: 'Quiet room', seconds: 65,
      results: [
        { ...r, id: 'length', heard: [...r.heard] },
        { ...r, id: 'width', heard: [...r.heard], corrected: true },
        { ...r, id: 'ceiling', heard: [...r.heard], wrong: true },
        { ...r, id: 'aware', value: 'no', how: 'tapped', heard: [], ms: null },
        { ...r, id: 'photo-door', value: 'photo', heard: [], ms: null },
      ],
    }
    expect(score(run)).toMatchObject({ asked: 3, first: 1, wrong: 1 })
    expect(report(run, 'iPhone')).toContain('1 of 3 spoken answers right first time')
  })
})
