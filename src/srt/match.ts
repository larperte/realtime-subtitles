// Fuzzy subtitle matching for drift auto-correction.
//
// The ASR transcript is in the *source* language of the movie; the displayed
// subtitles are in the *target* language. So drift correction matches the
// transcript against a *source-language* subtitle track (fetched separately),
// never against the translated track. We constrain the search to a time window
// around the current clock position — drift is usually small — and score each
// nearby cue by character ratio + word recall, taking the best.

import type { SubLine } from './parse'

const kanaOrHangul = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

function normalize(s: string): string {
  const text = s.normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  // ASR and subtitles often insert different spaces within the same Korean
  // sentence. Japanese punctuation can similarly split a word in just one track.
  return kanaOrHangul.test(text) ? text.replace(/ /g, '') : text
}

/** Edit distance (rolling arrays). */
function levenshtein(a: string | string[], b: string | string[]): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length
  let prev = new Array(b.length + 1)
  let curr = new Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    ;[prev, curr] = [curr, prev]
  }
  return prev[b.length]
}

function charRatio(a: string, b: string): number {
  const denom = Math.max(a.length, b.length, 1)
  return 1 - levenshtein(a, b) / denom
}

/** Fraction of a's words that appear in b (ASR is usually a subset of the line). */
function wordRecall(a: string, b: string): number {
  const wa = a.split(' ').filter(Boolean)
  const wb = new Set(b.split(' ').filter(Boolean))
  if (wa.length === 0) return 0
  let hit = 0
  for (const w of wa) if (wb.has(w)) hit++
  return hit / wa.length
}

function distinctive(text: string): boolean {
  if (kanaOrHangul.test(text)) {
    const characters = text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu) ?? []
    return characters.length >= 8 && new Set(characters).size >= 4
  }
  return text.split(' ').length >= 3 || /[\p{Script=Han}]{5}/u.test(text)
}

function cueScore(normalizedTranscript: string, normalizedLine: string): number {
  if (kanaOrHangul.test(normalizedTranscript)) {
    return normalizedLine.includes(normalizedTranscript) ? 1 : charRatio(normalizedTranscript, normalizedLine)
  }
  return Math.max(charRatio(normalizedTranscript, normalizedLine), wordRecall(normalizedTranscript, normalizedLine))
}

export interface MatchResult {
  line: SubLine
  score: number
  /** How many ms to nudge the clock so now aligns with the matched cue. */
  driftMs: number
}

/**
 * Find the best-matching cue for `transcript` near `centerMs`. Returns null when
 * nothing scores at or above `minScore`. `lines` must be start-sorted.
 */
export function bestMatchingCue(
  lines: SubLine[],
  transcript: string,
  centerMs: number,
  windowMs = 90_000,
  minScore = 0.4,
): MatchResult | null {
  const t = normalize(transcript)
  if (!distinctive(t) || lines.length === 0) return null
  let best: MatchResult | null = null
  for (const line of lines) {
    if (Math.abs(line.start - centerMs) > windowMs) continue
    const score = cueScore(t, normalize(line.text))
    if (best === null || score > best.score) {
      best = { line, score, driftMs: line.start - centerMs }
    }
  }
  return best && best.score >= minScore ? best : null
}

/** Locate a distinctive calibration sample anywhere in the selected film's source track. */
export function lockPosition(
  lines: SubLine[],
  recentTexts: string[],
  minScore = 0.75,
): number | null {
  if (lines.length === 0 || recentTexts.length === 0) return null
  // The most recent heard line is the strongest indicator of "now", so try
  // lines newest-first and lock on the first one that matches confidently.
  for (const text of recentTexts.slice().reverse()) {
    const t = normalize(text)
    if (!distinctive(t)) continue
    let bestScore = 0
    let secondScore = 0
    let bestStart: number | null = null
    for (const line of lines) {
      const normLine = normalize(line.text)
      if (normLine === '') continue
      const score = cueScore(t, normLine)
      if (score > bestScore) {
        secondScore = bestScore
        bestScore = score
        bestStart = line.start
      } else if (score > secondScore) secondScore = score
    }
    if (bestScore >= minScore && bestScore - secondScore >= 0.08 && bestStart !== null) return bestStart
  }
  return null
}

// Match the part actually heard: the sample can begin halfway through its
// first cue and end halfway through its last. A Japanese or Korean character
// is a matching unit even when the soundtrack has no reliable word boundaries.
function tokens(text: string): string[] {
  if (kanaOrHangul.test(text)) return Array.from(text)
  return text.match(/[\p{Script=Han}]|[^\s\p{Script=Han}]+/gu) ?? []
}

function phraseScore(heard: string[], phrase: string[], characterUnits: boolean): number {
  const length = Math.max(heard.length, phrase.length)
  if (Math.min(heard.length, phrase.length) < length * 0.7) return 0
  const wordScore = 1 - levenshtein(heard, phrase) / length
  if (characterUnits) return wordScore >= 0.8 ? wordScore : 0
  const characterScore = charRatio(heard.join(' '), phrase.join(' '))
  return wordScore >= 0.8 || characterScore >= 0.88 ? Math.max(wordScore, characterScore) : 0
}

/** Return the start of the first subtitle heard in a manual calibration. */
export function findCalibrationPosition(
  lines: SubLine[], transcript: string, centerMs: number, windowMs: number,
): number | null {
  const query = normalize(transcript)
  if (!distinctive(query)) return null
  const characterUnits = kanaOrHangul.test(query)
  const nearby = characterUnits ? null : bestMatchingCue(lines, query, centerMs, windowMs, 0.72)
  if (nearby && normalize(nearby.line.text).includes(query)) return nearby.line.start

  const heard = tokens(query)
  const normalized = lines.map(line => normalize(line.text))
  const words = normalized.map(tokens)
  const scores = new Map<number, number>()
  const maxLength = Math.floor(heard.length / 0.7)
  for (let i = 0; i < lines.length; i++) {
    // The same syllable can occur several times within a cue; only count
    // candidate spans short enough to have a chance of passing phraseScore.
    for (let first = words[i].indexOf(heard[0], Math.max(0, words[i].length - maxLength));
      first >= 0; first = words[i].indexOf(heard[0], first + 1)) {
      let prefix = words[i].slice(first)
      for (let j = i + 1; j < lines.length && j <= i + 2 && prefix.length < maxLength; j++) {
        if (lines[j].start - lines[i].start > 8000 || lines[j].start - lines[j - 1].end > 2000) break
        const ending = heard[heard.length - 1]
        for (let last = words[j].indexOf(ending); last >= 0 && last + prefix.length < maxLength;
          last = words[j].indexOf(ending, last + 1)) {
          const score = phraseScore(heard, prefix.concat(words[j].slice(0, last + 1)), characterUnits)
          if (score > (scores.get(lines[i].start) ?? 0)) scores.set(lines[i].start, score)
        }
        prefix = prefix.concat(words[j])
      }
    }
  }
  if (!characterUnits && !scores.size) return nearby?.line.start ?? lockPosition(lines, [query])

  // A single cue elsewhere can contain the same dialogue as a run of cues.
  // Compare distinct start times so different group lengths at the same
  // position count as one candidate and a repeated remote scene stays ambiguous.
  for (let i = 0; i < lines.length; i++) {
    const score = cueScore(query, normalized[i])
    const start = lines[i].start
    if (score >= (characterUnits ? 0.8 : 0.72)) scores.set(start, Math.max(score, scores.get(start) ?? 0))
  }
  if (!scores.size) return null
  const ranked = [...scores].sort((a, b) => b[1] - a[1])
  const local = ranked.filter(([start]) => Math.abs(start - centerMs) <= windowMs)
  const preferLocal = local.length > 0 && local[0][1] >= ranked[0][1] - 0.08
  const [best, second] = preferLocal ? local : ranked
  return best[1] - (second?.[1] ?? 0) >= 0.08 ? best[0] : null
}
