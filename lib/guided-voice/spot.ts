// Picks out everything useful in a stretch of free talk ("I'm in the bathroom,
// um, left wall's three point six and the skirting's swollen"). Like
// match.ts, it scores allowed phrases against the speech model's guesses, but
// takes any number of them in a row, with other words between at a cost.
import type { Grammar, WordPieces } from './match'

export type Spotted = {
  say: string
  value: string | number
  /** Frames (40 ms each) it was said in. */
  from: number
  to: number
  /** 0 is a perfect fit, lower is worse. */
  fit: number
}

/** Set by measuring synthetic voices talking freely, and chatter (Dec 2026). */
export const COST = { words: 1.5, frame: 0.3, phrase: 0.5, beam: 30 }
/** Looser than this is more likely chatter that happens to sound alike. */
export const GOOD_FIT = -1.3

type Step = { before: number; end: number; from: number; to: number; fit: number }

export function spotPhrases(logprobs: Float32Array, frames: number, wp: WordPieces, grammar: Grammar, cost = COST): { raw: string; found: Spotted[] } {
  const V = wp.pieces.length
  const blank = wp.blank
  const best = new Float64Array(frames)
  const upTo = new Float64Array(frames + 1)
  const free: number[] = []
  let last = -1
  for (let t = 0; t < frames; t++) {
    let bi = 0
    for (let v = 1; v < V; v++) if (logprobs[t * V + v] > logprobs[t * V + bi]) bi = v
    best[t] = logprobs[t * V + bi]
    upTo[t + 1] = upTo[t] + best[t]
    if (bi !== blank && bi !== last) free.push(bi)
    last = bi
  }

  const { arcFrom, arcTo, arcPiece, nodes, ends } = grammar
  const arcs = arcFrom.length
  // Arcs come in order of the node they leave, so whole nodes can be passed over
  const firstArc = new Int32Array(nodes + 1).fill(arcs)
  for (let a = arcs - 1; a >= 0; a--) firstArc[arcFrom[a]] = a
  for (let n = nodes - 1; n >= 0; n--) if (firstArc[n] === arcs) firstArc[n] = firstArc[n + 1]
  // The last frame anything was being said from each node
  const live = new Int32Array(nodes).fill(-2)
  const endsAt = new Map<number, number[]>()
  ends.forEach((e, i) => { const list = endsAt.get(e.node); if (list) list.push(i); else endsAt.set(e.node, [i]) })
  const fresh = () => new Float64Array(nodes).fill(-Infinity)
  // As in match.ts, plus where each path began and what came before it
  const said = new Float64Array(arcs).fill(-Infinity)
  const saidBegan = new Int32Array(arcs)
  let node = fresh()
  let next = fresh()
  let nodePiece = new Int32Array(nodes).fill(-1)
  let nextPiece = new Int32Array(nodes)
  let nodeBegan = new Int32Array(nodes)
  let nextBegan = new Int32Array(nodes)
  const pause = fresh()
  const pauseBegan = new Int32Array(nodes)
  // A path's beginning: the frame, its score then, and the phrases before it
  const startScore = new Float64Array(frames + 1)
  const startStep = new Int32Array(frames + 1)
  const steps: Step[] = []
  let quiet = 0
  let quietStep = -1
  let other = -Infinity
  let otherStep = -1

  for (let t = 0; t < frames; t++) {
    const row = t * V
    startScore[t] = Math.max(quiet, other)
    startStep[t] = quiet >= other ? quietStep : otherStep
    pause[0] = startScore[t]
    pauseBegan[0] = t
    const reached: number[] = []
    next.fill(-Infinity)
    nextPiece.fill(-1)
    // Far behind the best path so far: not worth carrying on
    const floor = startScore[t] - cost.beam
    for (let f = 0; f < nodes; f++) {
      const going = pause[f] > floor || node[f] > floor
      if (!going && live[f] < t - 1) continue
      for (let a = firstArc[f]; a < firstArc[f + 1]; a++) {
      const p = arcPiece[a]
      let s = said[a]
      if (pause[f] > s) { s = pause[f]; saidBegan[a] = pauseBegan[f] }
      if (node[f] > s && nodePiece[f] !== p) { s = node[f]; saidBegan[a] = nodeBegan[f] }
      if (s === -Infinity) continue
      s += logprobs[row + p]
      if (s < floor) { said[a] = -Infinity; continue }
      said[a] = s
      live[f] = t
      const n = arcTo[a]
      if (s > next[n]) { next[n] = s; nextPiece[n] = p; nextBegan[n] = saidBegan[a]; if (endsAt.has(n)) reached.push(n) }
      }
    }
    const b = logprobs[row + blank]
    for (let n = 1; n < nodes; n++) {
      if (node[n] > pause[n]) { pause[n] = node[n]; pauseBegan[n] = nodeBegan[n] }
      pause[n] += b
    }
    ;[node, next] = [next, node]
    ;[nodePiece, nextPiece] = [nextPiece, nodePiece]
    ;[nodeBegan, nextBegan] = [nextBegan, nodeBegan]

    let top = -Infinity
    let topEnd = -1
    let topFit = 0
    for (const n of new Set(reached)) for (const e of endsAt.get(n)!) {
      if (node[n] - cost.phrase <= top) continue
      const from = nodeBegan[n]
      const fit = (node[n] - startScore[from] - (upTo[t + 1] - upTo[from])) / (ends[e].words + 1)
      if (fit < GOOD_FIT) continue
      top = node[n] - cost.phrase
      topEnd = e
      topFit = fit
    }
    const wasQuiet = quiet
    const wasStep = quietStep
    quiet += b
    if (top > quiet) {
      const from = nodeBegan[ends[topEnd].node]
      quiet = top
      quietStep = steps.push({ before: startStep[from], end: topEnd, from, to: t + 1, fit: topFit }) - 1
    }
    if (wasQuiet - cost.words > other) { other = wasQuiet - cost.words; otherStep = wasStep }
    other += best[t] - cost.frame
  }

  const found: Spotted[] = []
  for (let s = quiet >= other ? quietStep : otherStep; s >= 0; s = steps[s].before) {
    const { end, from, to, fit } = steps[s]
    found.unshift({ say: ends[end].say, value: ends[end].value, from, to, fit })
  }
  return { raw: wp.text(free), found }
}
