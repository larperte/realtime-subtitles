/** Read seconds, minutes:seconds or hours:minutes:seconds as a film position in milliseconds. */
export function parseTimecode(input: string): number | null {
  const parts = input.trim().normalize('NFKC').split(':')
  if (parts.length > 3 || !/^\d+$/.test(parts[0])) return null
  let seconds = Number(parts[0])
  for (const part of parts.slice(1)) {
    if (!/^[0-5]?\d$/.test(part)) return null
    seconds = seconds * 60 + Number(part)
  }
  const ms = seconds * 1000
  return Number.isSafeInteger(ms) ? ms : null
}

// Monotonic film clock with explicit pause, resume and subtitle correction.
export class PlaybackClock {
  private epoch = 0 // monotonic time when (re)started
  private pausedTotal = 0 // accumulated paused ms
  private pausedSince: number | null = null
  private baseOffset = 0 // starting position plus any manual correction, ms
  private running = false

  /** Begin tracking from zero. */
  start(): void {
    this.seek(0)
  }

  /** Jump to a position and immediately play, even after pausing or stopping. */
  seek(ms: number): void {
    if (!Number.isSafeInteger(ms) || ms < 0) throw new RangeError('Invalid playback position')
    this.epoch = performance.now()
    this.pausedTotal = 0
    this.pausedSince = null
    this.baseOffset = ms
    this.running = true
  }

  /** Freeze the clock (movie paused). */
  pause(): void {
    if (this.running && this.pausedSince === null) this.pausedSince = performance.now()
  }

  /** Unfreeze the clock; the paused span is added to pausedTotal. */
  resume(): void {
    if (this.pausedSince !== null) {
      this.pausedTotal += performance.now() - this.pausedSince
      this.pausedSince = null
    }
  }

  /** Shift the whole timeline by deltaMs (e.g. +5000 to correct drift). */
  nudge(deltaMs: number): void {
    this.baseOffset += deltaMs
  }

  /** Stop tracking entirely. */
  stop(): void {
    this.running = false
  }

  get isRunning(): boolean {
    return this.running
  }

  get isPaused(): boolean {
    return this.pausedSince !== null
  }

  /** Elapsed ms into the movie. */
  elapsed(): number {
    if (!this.running) return 0
    const now = performance.now()
    const capped = this.pausedSince !== null ? this.pausedSince : now
    return capped - this.epoch - this.pausedTotal + this.baseOffset
  }
}
