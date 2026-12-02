import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import type { PlaybackClock } from '../clock'
import { getViteEnv } from '../config'

// 16 kHz mono, signed 16-bit PCM.
const BYTES_PER_MS = 32
const BLOCK_BYTES = 20 * BYTES_PER_MS
const WAIT_MS = 12_000
const MAX_PHRASE_MS = 8_000
const PREROLL_MS = 300
const configuredGate = Number(getViteEnv('VITE_STT_SILENCE_RMS', '8'))
const minimumRms = Number.isFinite(configuredGate) && configuredGate > 0 ? configuredGate : 8
const LOW_VOLUME_RMS = 128 // About -48 dBFS, measured before any amplification.

function blockLevels(pcm: Uint8Array) {
  const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const count = pcm.byteLength / 2
  let sum = 0, squares = 0, differences = 0
  let previous = samples.getInt16(0, true)
  for (let offset = 0; offset < pcm.byteLength; offset += 2) {
    const value = samples.getInt16(offset, true)
    sum += value
    squares += value * value
    differences += (value - previous) ** 2
    previous = value
  }
  // A constant offset from the input is not an audible signal.
  const power = Math.max(0, squares / count - (sum / count) ** 2)
  // Relative first-difference energy distinguishes deep rumble and broadband
  // hiss from voiced syllables, independently of the microphone's input gain.
  // The whole waveform, including unvoiced consonants, is kept for transcription.
  const differencePower = differences / Math.max(1, count - 1)
  const speechBand = power > 0 && differencePower >= power * 0.004 && differencePower <= power * 1.2
  return { level: Math.sqrt(power), speechBand }
}

// Use one gain for the complete utterance, with headroom for transient peaks.
// This preserves the sample count, pauses, and the recognizer's word timestamps.
function amplifyQuietSpeech(pcm: Uint8Array, voiceRms: number): Uint8Array {
  if (voiceRms >= 2000) return pcm
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  let peak = 0
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(view.getInt16(i, true)))
  const gain = Math.min(64, 2000 / voiceRms, 26000 / peak)
  if (gain > 1) {
    for (let i = 0; i < pcm.length; i += 2) view.setInt16(i, Math.round(view.getInt16(i, true) * gain), true)
  }
  return pcm
}

// Compare robust frame levels so a single click does not turn a stationary
// fan or motor into three seconds of apparent dialogue.
function steadyQuietLevel(levels: number[]): number {
  if (!levels.length) return 0
  const sorted = [...levels].sort((a, b) => a - b)
  const quiet = sorted[Math.floor(sorted.length * 0.1)]
  const loud = sorted[Math.floor(sorted.length * 0.9)]
  return loud < 256 && loud <= quiet * 1.35 ? sorted[Math.floor(sorted.length / 2)] : 0
}

interface CapturedDialogue {
  receivedAudio: boolean
  receivedMs: number
  lowVolume: boolean
  audio?: { bytes: Uint8Array; playbackAtWord: (startMs?: number) => number }
}

export function captureDialogue(
  bridge: EvenAppBridge, clock: PlaybackClock, signal: AbortSignal,
  onLevel: (rms: number) => void,
): Promise<CapturedDialogue> {
  return new Promise(resolve => {
    const buffer = new Uint8Array((WAIT_MS + MAX_PHRASE_MS) * BYTES_PER_MS)
    const startedAt = performance.now()
    const frames: { endByte: number; playbackEnd: number; paused: boolean }[] = []
    let used = 0
    let candidate: { byte: number; playbackMs: number; voicedMs: number; levels: number[]; checkedBackground: boolean } | null = null
    const recentLevels: number[] = []
    let backgroundRms = 0, nextEstimateMs = 100, gateCeiling = 64
    let loudMs = 0, faintMs = 0
    let confirmed = false
    let quietMs = 0
    let done = false
    let unsubscribe: (() => void) | undefined
    let timer = window.setTimeout(finish, WAIT_MS)

    function discardCandidate() {
      if (confirmed) {
        window.clearTimeout(timer)
        timer = window.setTimeout(finish, startedAt + WAIT_MS - performance.now())
      }
      candidate = null
      confirmed = false
    }

    function finish() {
      if (done) return
      done = true
      window.clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      unsubscribe?.()
      if (!signal.aborted && confirmed && candidate && candidate.voicedMs >= 500) {
        const start = Math.max(0, candidate.byte - PREROLL_MS * BYTES_PER_MS)
        const onset = candidate.playbackMs
        // A soundtrack can open the gate before the first spoken word. Map
        // the recognizer's word time back to the film clock at that PCM frame.
        const playbackAtWord = (startMs?: number) => {
          if (startMs === undefined || !Number.isFinite(startMs) || startMs < 0) return onset
          const byte = start + startMs * BYTES_PER_MS
          const frame = byte < used ? frames.find(f => f.endByte > byte) : undefined
          if (!frame) return onset
          return Math.max(0, frame.playbackEnd - (frame.paused ? 0 : (frame.endByte - byte) / BYTES_PER_MS))
        }
        const levels = candidate.levels.sort((a, b) => a - b)
        const voiceRms = levels[Math.floor(levels.length * 0.8)]
        const bytes = amplifyQuietSpeech(buffer.slice(start, used), voiceRms)
        resolve({ audio: { bytes, playbackAtWord }, lowVolume: voiceRms < LOW_VOLUME_RMS,
          receivedAudio: true, receivedMs: used / BYTES_PER_MS })
      } else {
        // A one-frame switch-on click says nothing about the following dialogue
        // level. A longer, clearly audible sound on its own is an unclear sample.
        const lowVolume = loudMs <= 40 || (loudMs < 200 && faintMs >= 500)
        resolve({ receivedAudio: used > 0, receivedMs: used / BYTES_PER_MS, lowVolume })
      }
    }

    unsubscribe = bridge.onEvenHubEvent(event => {
      const pcm = event.audioEvent?.audioPcm
      if (done || signal.aborted || !pcm?.length) return
      const length = pcm.length - pcm.length % 2
      if (!length) return
      const playbackEnd = clock.elapsed()
      frames.push({ endByte: used + length, playbackEnd, paused: clock.isPaused })
      let peak = 0
      for (let offset = 0; offset < length && !done; offset += BLOCK_BYTES) {
        const block = pcm.subarray(offset, offset + Math.min(BLOCK_BYTES, length - offset, buffer.length - used))
        const { level, speechBand } = blockLevels(block)
        peak = Math.max(peak, level)
        const duration = block.length / BYTES_PER_MS
        if (level >= LOW_VOLUME_RMS) loudMs += duration
        else if (speechBand && level >= 2) faintMs += duration
        // A quiet room permits a lower threshold. Against ambient noise, prefer
        // syllables that rise above the recent quiet intervals. Keep normal
        // speech eligible even when the recording starts halfway through a line.
        const gate = Math.max(minimumRms, Math.min(gateCeiling, backgroundRms * 1.8))
        recentLevels.push(level)
        if (recentLevels.length > 50) recentLevels.shift()
        nextEstimateMs -= duration
        if (nextEstimateMs <= 0) {
          const sorted = [...recentLevels].sort((a, b) => a - b)
          backgroundRms = sorted[Math.floor(sorted.length * 0.2)]
          nextEstimateMs = 100
        }
        if (speechBand && level >= gate) {
          if (!candidate) {
            const remainingMs = clock.isPaused ? 0 : (length - offset) / BYTES_PER_MS
            candidate = { byte: used, playbackMs: Math.max(0, playbackEnd - remainingMs), voicedMs: 0,
              levels: [], checkedBackground: false }
          }
          candidate.voicedMs += duration
          candidate.levels.push(level)
          quietMs = 0
        } else {
          quietMs += duration
        }
        buffer.set(block, used)
        used += block.length
        if (candidate) {
          const phraseMs = (used - candidate.byte) / BYTES_PER_MS
          if (!confirmed && candidate.voicedMs >= 200) {
            confirmed = true
            window.clearTimeout(timer)
            // Wall-clock limits also close the microphone if delivery stalls.
            const remaining = startedAt + WAIT_MS + MAX_PHRASE_MS - performance.now()
            timer = window.setTimeout(finish, Math.min(remaining, MAX_PHRASE_MS - phraseMs))
          }
          if (confirmed && !candidate.checkedBackground && phraseMs >= 3000) {
            candidate.checkedBackground = true
            const steady = steadyQuietLevel(recentLevels)
            const foreground = steadyQuietLevel(candidate.levels)
            if (steady > 0 && Math.abs(foreground - steady) <= steady * 0.3) {
              gateCeiling = Math.max(gateCeiling, steady * 1.8)
              discardCandidate()
            }
          }
          if (candidate && confirmed && (phraseMs >= MAX_PHRASE_MS ||
              (phraseMs >= 3_000 && candidate.voicedMs >= 500 && quietMs >= 900))) {
            finish()
          } else if (candidate && ((!confirmed && quietMs >= 500) || (candidate.voicedMs < 500 && quietMs >= 900))) {
            // Discard an isolated bump and keep waiting within the original window.
            discardCandidate()
          }
        }
        if (used === buffer.length || (!confirmed && used >= WAIT_MS * BYTES_PER_MS)) finish()
      }
      if (!done) onLevel(peak)
    })
    if (done) unsubscribe()
    else if (signal.aborted) finish()
    else signal.addEventListener('abort', finish, { once: true })
  })
}
