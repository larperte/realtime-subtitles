// Decide whether two subtitle files run on the same film timeline.
import type { SubLine } from './parse'

const tolerance = 650
const maxShift = 60_000
const bin = 100

/** Share of `from` cues that start together with a `to` cue, for each quarter of the film. */
function coincidence(from: SubLine[], to: SubLine[], shift: number, extent: number, within = tolerance): number[] {
  const totals = [0, 0, 0, 0], hits = [0, 0, 0, 0]
  let j = 0
  for (const line of from) {
    const start = line.start + shift
    const quarter = Math.max(0, Math.min(3, Math.floor(4 * start / extent)))
    totals[quarter]++
    while (j < to.length && to[j].start < start - within) j++
    if (j < to.length && to[j].start <= start + within) hits[quarter]++
  }
  return totals.map((total, i) => total >= 10 ? hits[i] / total : 0)
}

function comparable(a: SubLine[], b: SubLine[]): boolean {
  const lengths = [a.length, b.length]
  return Math.min(...lengths) >= 40 && Math.max(...lengths) <= 2 * Math.min(...lengths)
}

const reaches = (shares: number[], minimum: number) => shares.every(value => value >= minimum)

// Independent translations need not share a cue count. Sample both files'
// cue start times across the film before joining a manually chosen, unlabeled
// file to another release. One opening line, matching FPS, or a similar last
// time alone is insufficient evidence.
export function similarTimeline(a: SubLine[], b: SubLine[]): boolean {
  if (!comparable(a, b)) return false
  const extent = Math.max(a.at(-1)!.end, b.at(-1)!.end)
  return reaches(coincidence(a, b, 0, extent), 0.7) && reaches(coincidence(b, a, 0, extent), 0.7)
}

function aligned(track: SubLine[], reference: SubLine[], shift: number): boolean {
  const end = track.at(-1)!.end + shift, otherEnd = reference.at(-1)!.end
  const extent = Math.max(end, otherEnd)
  if (Math.abs(end - otherEnd) > extent * 0.025) return false
  const forward = coincidence(track, reference, shift, extent)
  const back = coincidence(reference, track, -shift, extent)
  // One file can put two spoken lines in one cue, or caption songs and signs
  // that the other leaves out. Nearly all cues must still agree one way round.
  return (reaches(forward, 0.7) && reaches(back, 0.5)) || (reaches(back, 0.7) && reaches(forward, 0.5))
}

/** The commonest distance from a `track` cue to a `reference` cue within a minute. */
function commonShift(track: SubLine[], reference: SubLine[]): number {
  const counts = new Array<number>(2 * maxShift / bin + 1).fill(0)
  let first = 0
  for (const { start } of track) {
    while (first < reference.length && reference[first].start < start - maxShift) first++
    for (let i = first; i < reference.length && reference[i].start <= start + maxShift; i++) {
      counts[Math.round((reference[i].start - start + maxShift) / bin)]++
    }
  }
  let best = 0, bestCount = -1
  for (let i = 0; i < counts.length; i++) {
    let near = 0
    for (let j = Math.max(0, i - 3); j <= Math.min(counts.length - 1, i + 3); j++) near += counts[j]
    const shift = i * bin - maxShift
    if (near > bestCount || (near === bestCount && Math.abs(shift) < Math.abs(best))) {
      best = shift
      bestCount = near
    }
  }
  // The peak is as wide as the smoothing. Settle on the middle of the pairs it found.
  const pairs: number[] = []
  let j = 0
  for (const { start } of track) {
    while (j < reference.length && reference[j].start < start + best - tolerance) j++
    if (j < reference.length && reference[j].start <= start + best + tolerance) pairs.push(reference[j].start - start)
  }
  return pairs.sort((a, b) => a - b)[pairs.length >> 1] ?? 0
}

/** How closely the cue starts agree after a move, from 0 to 1. */
function closeness(track: SubLine[], reference: SubLine[], shift: number): number {
  const extent = Math.max(track.at(-1)!.end + shift, reference.at(-1)!.end)
  const shares = [...coincidence(track, reference, shift, extent, 300), ...coincidence(reference, track, -shift, extent, 300)]
  return shares.reduce((sum, value) => sum + value, 0) / shares.length
}

/**
 * How far to move `track` so that it runs with captions from the actual
 * playback copy. A shift of 0 means the times already agree; null means the
 * two files belong to different cuts or speeds and no single move can join them.
 */
export function playbackFit(track: SubLine[], reference: SubLine[]): { shift: number; closeness: number } | null {
  if (track.length >= 3 && track.length === reference.length &&
      track.every((line, i) => line.start === reference[i].start && line.end === reference[i].end)) return { shift: 0, closeness: 1 }
  if (!comparable(track, reference)) return null
  const fits = [0, commonShift(track, reference)].filter(shift => aligned(track, reference, shift))
    .map(shift => ({ shift, closeness: closeness(track, reference, shift) }))
  // Leave a file that already agrees alone unless moving it is clearly better.
  return fits.length === 2 && fits[1].closeness < fits[0].closeness + 0.1 ? fits[0] : fits.at(-1) ?? null
}

export function moveLines(lines: SubLine[], shift: number): SubLine[] {
  if (!shift) return lines
  return lines.map(line => ({ ...line, start: Math.max(0, line.start + shift), end: line.end + shift }))
    .filter(line => line.end > line.start)
}
