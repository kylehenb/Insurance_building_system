// Which allowed answer fits the sound best. The speech model gives, for every
// 40 ms, how likely each word piece is; this scores each allowed phrase
// against that. Words around the answer ("um, it's about…") are allowed at a
// small cost. Anything that fits badly, or nearly as well as a different
// answer, is asked again rather than guessed.
import type { AnswerValue, Phrase } from './answers'

/** Every allowed phrase as one tree of letters, with every way the model could
 * spell them in word pieces. Shared beginnings are scored once. */
export type Grammar = {
  arcFrom: Int32Array
  arcTo: Int32Array
  arcPiece: Int32Array
  nodes: number
  ends: { node: number; value: AnswerValue; say: string; words: number }[]
}

export type Heard = {
  /** clear: use it. unsure: two answers fit. unclear: nothing fits. */
  result: 'clear' | 'unsure' | 'unclear'
  value: AnswerValue | null
  say: string | null
  alternative: AnswerValue | null
  /** What the model wrote with no limits, for checking misses. */
  raw: string
  fit: number
  overall: number
  gap: number
}

export class WordPieces {
  readonly pieces: string[]
  readonly blank: number
  private ids = new Map<string, number>()
  private longest = 1

  constructor(tokensTxt: string) {
    this.pieces = tokensTxt.trim().split('\n').map(l => l.slice(0, l.lastIndexOf(' ')))
    this.blank = this.pieces.length - 1
    this.pieces.forEach((p, i) => { if (i < this.blank) { this.ids.set(p, i); this.longest = Math.max(this.longest, p.length) } })
  }

  grammar(phrases: Phrase[]): Grammar {
    const children: Map<string, number>[] = [new Map()]
    const ends: Grammar['ends'] = []
    const seen = new Set<string>()
    for (const { say, value } of phrases) {
      const key = `${say}|${value}`
      if (seen.has(key)) continue
      seen.add(key)
      let node = 0
      for (const ch of '▁' + say.replace(/ /g, '▁')) {
        let next = children[node].get(ch)
        if (next === undefined) {
          next = children.length
          children.push(new Map())
          children[node].set(ch, next)
        }
        node = next
      }
      ends.push({ node, value, say, words: say.split(' ').length })
    }
    const from: number[] = []
    const to: number[] = []
    const piece: number[] = []
    const walk = (start: number, node: number, text: string) => {
      for (const [ch, next] of children[node]) {
        const spelled = text + ch
        const id = this.ids.get(spelled)
        if (id !== undefined) { from.push(start); to.push(next); piece.push(id) }
        if (spelled.length < this.longest) walk(start, next, spelled)
      }
    }
    for (let n = 0; n < children.length; n++) walk(n, n, '')
    return { arcFrom: Int32Array.from(from), arcTo: Int32Array.from(to), arcPiece: Int32Array.from(piece), nodes: children.length, ends }
  }

  text(ids: number[]): string {
    return ids.map(i => this.pieces[i]).join('').replace(/▁/g, ' ').trim()
  }
}

const NUMBER_WORDS = /^(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\w+teen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half|points?)$/

/** Numbers heard but left out of the answer: "three point" is not 3. */
export function missedNumbers(raw: string, say: string): boolean {
  const left = say.split(' ')
  return raw.split(' ').some(w => {
    if (!NUMBER_WORDS.test(w)) return false
    const at = left.indexOf(w)
    if (at >= 0) left.splice(at, 1)
    return at < 0
  })
}

const EXTRA_WORDS_COST = 5
const EXTRA_FRAME_COST = 0.25
/** Take the answer when it fits well, or fits roughly and nothing else is close.
 * With other words around it ("it's about three metres"), the answer itself has
 * to be plainer, or chatter gets taken for an answer. fit: the answer alone;
 * overall: with everything else said counted against it.
 * Set by measuring synthetic voices, noise and unrelated chatter (Dec 2026). */
export function isClear(fit: number, overall: number, gap: number): boolean {
  if ((overall > -1.6 && gap > 0.7) || (overall > -3.5 && gap > 3)) return true
  return (fit > -0.9 && gap > 0.9) || (fit > -2 && gap > 9)
}

/** Sure enough to move on without reading it back (fast mode). Measured on 749
 * accepted answers, some with noise: lets about 4 in 5 right ones through, and
 * the only wrong one was "fifteen" for "fifty", so those are always read back. */
export function isSure(h: Heard): boolean {
  if (h.result !== 'clear' || h.fit <= -1 || h.gap <= 5) return false
  const lastNumber = h.say?.split(' ').filter(w => NUMBER_WORDS.test(w)).pop()
  return !lastNumber || !/(teen|ty)$/.test(lastNumber)
}

export function matchPhrases(logprobs: Float32Array, frames: number, wp: WordPieces, grammar: Grammar): Heard {
  const V = wp.pieces.length
  const blank = wp.blank
  // The model's own best guess, frame by frame
  const best = new Float64Array(frames)
  const free: number[] = []
  let last = -1
  let spoken = 0
  for (let t = 0; t < frames; t++) {
    let bi = 0
    for (let v = 1; v < V; v++) if (logprobs[t * V + v] > logprobs[t * V + bi]) bi = v
    best[t] = logprobs[t * V + bi]
    if (bi !== blank) {
      if (bi !== last) free.push(bi)
      spoken++
    }
    last = bi
  }
  const raw = wp.text(free)
  // before[t]: cost of frames 0..t-1 being silence, or other words
  const before = new Float64Array(frames + 1)
  const after = new Float64Array(frames + 1)
  let quiet = 0
  let noise = -EXTRA_WORDS_COST
  for (let t = 0; t < frames; t++) {
    quiet += logprobs[t * V + blank]
    noise = Math.max(noise, quiet - EXTRA_WORDS_COST) + best[t] - EXTRA_FRAME_COST
    before[t + 1] = Math.max(quiet, noise)
  }
  quiet = 0
  noise = -EXTRA_WORDS_COST
  for (let t = frames - 1; t >= 0; t--) {
    quiet += logprobs[t * V + blank]
    noise = Math.max(noise, quiet - EXTRA_WORDS_COST) + best[t] - EXTRA_FRAME_COST
    after[t] = Math.max(quiet, noise)
  }

  const { arcFrom, arcTo, arcPiece, nodes, ends } = grammar
  const arcs = arcFrom.length
  const said = new Float64Array(arcs).fill(-Infinity) // still saying this piece
  let node = new Float64Array(nodes).fill(-Infinity) // just finished a piece here…
  let nodePiece = new Int32Array(nodes).fill(-1) // …this one
  // The frame each path's answer began, to judge the answer apart from the words before it
  const saidFrom = new Int32Array(arcs)
  let nodeFrom = new Int32Array(nodes)
  let nextFrom = new Int32Array(nodes)
  const pauseFrom = new Int32Array(nodes)
  const pause = new Float64Array(nodes).fill(-Infinity) // silence since then
  let nextNode = new Float64Array(nodes)
  let nextPiece = new Int32Array(nodes)
  const scores = new Float64Array(ends.length).fill(-Infinity)
  const fits = new Float64Array(ends.length).fill(-Infinity)
  const upTo = new Float64Array(frames + 1)
  for (let t = 0; t < frames; t++) upTo[t + 1] = upTo[t] + best[t]
  for (let t = 0; t < frames; t++) {
    const row = t * V
    pause[0] = before[t]
    pauseFrom[0] = t
    nextNode.fill(-Infinity)
    nextPiece.fill(-1)
    for (let a = 0; a < arcs; a++) {
      const f = arcFrom[a]
      const p = arcPiece[a]
      let s = said[a]
      if (pause[f] > s) { s = pause[f]; saidFrom[a] = pauseFrom[f] }
      // The same piece twice needs a silence between, or it's one long piece
      if (node[f] > s && nodePiece[f] !== p) { s = node[f]; saidFrom[a] = nodeFrom[f] }
      if (s === -Infinity) continue
      s += logprobs[row + p]
      said[a] = s
      const n = arcTo[a]
      if (s > nextNode[n]) { nextNode[n] = s; nextPiece[n] = p; nextFrom[n] = saidFrom[a] }
    }
    const b = logprobs[row + blank]
    for (let n = 1; n < nodes; n++) {
      if (node[n] > pause[n]) { pause[n] = node[n]; pauseFrom[n] = nodeFrom[n] }
      pause[n] += b
    }
    ;[node, nextNode] = [nextNode, node]
    ;[nodePiece, nextPiece] = [nextPiece, nodePiece]
    ;[nodeFrom, nextFrom] = [nextFrom, nodeFrom]
    for (let e = 0; e < ends.length; e++) {
      const n = ends[e].node
      const s = node[n] + after[t + 1]
      if (s <= scores[e]) continue
      scores[e] = s
      const from = nodeFrom[n]
      fits[e] = (node[n] - before[from] - (upTo[t + 1] - upTo[from])) / (ends[e].words + 1)
    }
  }
  const byValue = new Map<AnswerValue, { score: number; say: string; fit: number; words: number }>()
  ends.forEach((e, i) => {
    const known = byValue.get(e.value)
    if (!known || scores[i] > known.score) byValue.set(e.value, { score: scores[i], say: e.say, fit: fits[i], words: e.words })
  })

  const ranked = [...byValue.entries()].sort((a, b) => b[1].score - a[1].score)
  const none: Heard = { result: 'unclear', value: null, say: null, alternative: null, raw, fit: -Infinity, overall: -Infinity, gap: 0 }
  if (!ranked.length || !spoken) return none
  const [value, top] = ranked[0]
  // Part of the same number is no rival: "point five" inside "three point five"
  const inside = (say: string) => typeof value === 'number' && ` ${top.say} `.includes(` ${say} `)
  const second = ranked.slice(1).find(([, r]) => !inside(r.say))
  const fit = top.fit
  const overall = (top.score - upTo[frames]) / (top.words + 1)
  const lead = second ? top.score - second[1].score : Infinity
  const partial = typeof value === 'number' && missedNumbers(raw, top.say)
  const result = isClear(fit, overall, lead) && !partial ? 'clear' : fit > -3.5 ? 'unsure' : 'unclear'
  return { result, value, say: top.say, alternative: second?.[0] ?? null, raw, fit, overall, gap: lead }
}
