// Subtitle timeline: given a playback time, find the line that is on screen now.
// Lines are time-sorted, so this is a binary search.

import type { SubLine } from './parse'

/**
 * Return the subtitle line active at time `tMs` (where `start <= t < end`),
 * or null when no cue covers that instant. `lines` must be start-sorted
 * (parseSubtitles already does this).
 */
export function findActiveLine(lines: SubLine[], tMs: number): SubLine | null {
  if (lines.length === 0) return null
  // Binary search for the last line whose start is <= tMs.
  let lo = 0
  let hi = lines.length - 1
  let ans = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lines[mid].start <= tMs) {
      ans = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (ans < 0) return null
  const line = lines[ans]
  return tMs < line.end ? line : null
}

/** Index of the line on screen at `tMs`, or else of the next one. */
export function nextLineIndex(lines: SubLine[], tMs: number): number {
  const index = lines.findIndex(line => line.end > tMs)
  return index < 0 ? lines.length - 1 : index
}

/** Human-readable `mm:ss` / `h:mm:ss` for a millisecond value. */
export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}
