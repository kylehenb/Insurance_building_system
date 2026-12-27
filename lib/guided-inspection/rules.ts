// The owner's repair rules for water damage (27 December 2026), used to
// suggest a scope. A suggestion only: 'ask' means the rules don't cover it, so
// it goes to the owner. Wording and reasons: docs/guided-inspections-plan.md §3.

/** Relative meter: 100 very wet, 70 wet but drying, 30 almost dry, 0 dry.
 * Between dry and 30 isn't settled with the owner yet, so it's asked about. */
export const ALMOST_DRY = 30
export const isWet = (reading: number | null) => reading !== null && reading > ALMOST_DRY

/** One high spot can be metal behind the wall. Worth one quick check, but not
 * once the wet area has been measured: that already shows it's no one-off. */
export function needsSpreadCheck(w: { reading: number | null; lengthM: number | null; heightMm: number | null }): boolean {
  if (!isWet(w.reading)) return false
  return !((w.lengthM ?? 0) >= 0.3 && (w.heightMm ?? 0) >= 100)
}

export const LARGE_AREA_M2 = 3

export type Wall = {
  /** brick: white set plaster over render. */
  type: 'brick' | 'plasterboard'
  reading: number | null
  /** Wet area in one place. */
  areaM2: number | null
  /** Blistering, peeling or staining. */
  damaged: boolean
  /** Needs paint for any reason, such as its skirting or cornice coming off. */
  painting: boolean
  /** The restorer has already taken the plaster off. */
  alreadyStripped?: boolean
  /** From the insurer or the restorer. */
  instruction?: 'strip' | 'leave' | null
}
export type WallRepair = { action: 'strip' | 'cut out' | 'replaster' | 'leave' | 'ask'; why: string }

export function wallRepair(w: Wall): WallRepair {
  if (w.alreadyStripped) return { action: 'replaster', why: 'The restorer has already stripped it' }
  if (w.type === 'plasterboard') {
    if (w.instruction === 'leave') return { action: 'leave', why: 'Instructed not to cut it out' }
    if (w.instruction === 'strip') return { action: 'cut out', why: 'Instructed to' }
    if (w.reading === null) return { action: 'ask', why: 'No moisture reading' }
    if (isWet(w.reading)) return { action: 'cut out', why: 'Elevated reading in plasterboard' }
    return w.reading > 0 ? { action: 'ask', why: 'Almost dry' } : { action: 'leave', why: 'Dry' }
  }
  if (w.instruction === 'strip') return { action: 'strip', why: 'Instructed to' }
  if (w.reading === null) return { action: 'ask', why: 'No moisture reading' }
  const strip: string | null = w.damaged ? 'Blistering, peeling or staining'
    : w.painting && w.reading > 0 ? 'It needs painting, and a wet wall can’t be painted'
    : isWet(w.reading) && (w.areaM2 ?? 0) > LARGE_AREA_M2 ? 'Over 3 m², too slow to dry naturally'
    : null
  if (strip && w.instruction === 'leave') return { action: 'ask', why: `Instructed to leave it, but: ${strip.toLowerCase()}` }
  if (strip) return w.reading > 0 && w.reading <= ALMOST_DRY && !w.damaged ? { action: 'ask', why: 'Almost dry, and it needs painting' } : { action: 'strip', why: strip }
  if (isWet(w.reading) && w.areaM2 === null) return { action: 'ask', why: 'The wet area hasn’t been measured' }
  return { action: 'leave', why: isWet(w.reading) ? 'Under 3 m² with no damage: dries naturally' : 'Dry or almost dry' }
}

export type FloorType = 'carpet' | 'hybrid' | 'laminate' | 'floating' | 'engineered' | 'solid timber'
/** doorway: any doorway, with or without a door. open: open plan, no doorway. */
export type Link = { from: string; to: string; by: 'doorway' | 'open' | 'stairs' }
export type FloorExtent = {
  /** Whole areas of new floor. For solid timber: where the damaged section is. */
  replace: string[]
  sand: string[]
  /** Where it stops: the insurer expects a threshold, or the owner pays to go on. */
  cutOffs: Link[]
  /** Something for the owner to decide. */
  ask: string | null
}

function reach(from: string[], links: Link[], through: Link['by'][]): string[] {
  const seen = new Set(from)
  const queue = [...from]
  while (queue.length) {
    const at = queue.shift()!
    for (const l of links) {
      if (!through.includes(l.by) || (l.from !== at && l.to !== at)) continue
      const next = l.from === at ? l.to : l.from
      if (!seen.has(next)) { seen.add(next); queue.push(next) }
    }
  }
  return [...seen]
}

/** How far a floor goes, by most insurers' cut-off points. links: only between
 * areas with this same floor. Stairs are done only when they're damaged
 * themselves, so they're listed as damaged areas of their own, not reached. */
export function floorExtent(type: FloorType, damaged: string[], links: Link[], canMatch: boolean | null = null): FloorExtent {
  const timber = type === 'solid timber'
  const area = reach(damaged, links, timber ? ['open', 'doorway'] : ['open'])
  const cutOffs = links.filter(l => area.includes(l.from) !== area.includes(l.to))
  if (!timber) return { replace: area, sand: [], cutOffs, ask: null }
  return {
    replace: damaged, sand: area, cutOffs,
    ask: canMatch ? null : canMatch === false ? 'The timber can’t be matched' : 'Can the timber be matched?',
  }
}
