// On-device subtitle cache. A resolved movie's subtitle tracks (source for
// matching, target for display) are persisted with the Even Hub SDK's
// setLocalStorage/getLocalStorage so a re-open of the same film reuses the
// tracks instead of re-downloading them.

import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import type { SubLine } from './srt/parse'
import { isValidSubtitleLanguage, type ResolvedMovie } from './movie/subtitles'
import { editionLabels } from './movie/editions'
import { originLabels } from './movie/origin'

const PREFIX = 'subtitles/'

/** Automatic selection keeps its existing cache key across app upgrades. */
export function cacheKey(title: string, targetLang: string, sourceLang?: string, edition = 'auto'): string {
  const raw = [title.toLowerCase().trim(), targetLang, sourceLang, edition === 'auto' ? '' : edition].filter(Boolean).join('|')
  let h = 5381
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) | 0
  return PREFIX + (h >>> 0).toString(36)
}

export async function saveSubtitles(bridge: EvenAppBridge, key: string, movie: ResolvedMovie): Promise<boolean> {
  const backup = 'webview/' + key
  const raw = JSON.stringify(movie)
  try {
    if (await bridge.setLocalStorage(key, raw)) {
      try { localStorage.removeItem(backup) } catch { /* Native storage succeeded. */ }
      return true
    }
  } catch { /* The WebView also has persistent app-local storage. */ }
  try {
    localStorage.setItem(backup, raw)
    return true
  } catch {
    return false
  }
}

/**
 * Load a cached movie. Returns null on miss, on parse failure, or when the
 * cached display track is not a valid Chinese track (stale/corrupt cache is
 * discarded so the app re-downloads).
 */
export async function loadSubtitles(bridge: EvenAppBridge, key: string, targetLang = 'zh', sourceLang = 'en'): Promise<ResolvedMovie | null> {
  let raw = ''
  try { raw = localStorage.getItem('webview/' + key) || '' } catch { /* Use native storage. */ }
  try {
    if (!raw) raw = await bridge.getLocalStorage(key)
  } catch {
    return null
  }
  if (!raw) return null
  try {
    const movie = JSON.parse(raw) as ResolvedMovie
    if (typeof movie.title !== 'string' || !Array.isArray(movie.matchLines) || !Array.isArray(movie.displayLines)) return null
    const valid = (l: SubLine) => l && Number.isFinite(l.start) && Number.isFinite(l.end) && l.start >= 0 && l.end > l.start && typeof l.text === 'string'
    if (!movie.displayLines.length || !movie.displayLines.every(valid) || !movie.matchLines.every(valid)) return null
    const sourceOnly = movie.displayKind === 'source'
    const validSource = movie.matchLines.length > 0 && isValidSubtitleLanguage(movie.matchLines, sourceLang)
    const displayLanguage = sourceOnly ? movie.displayLanguage || sourceLang : targetLang
    if (typeof displayLanguage !== 'string' || !isValidSubtitleLanguage(movie.displayLines, displayLanguage)) return null
    const displayEnd = movie.displayLines.at(-1)!.end
    const sourceEnd = movie.matchLines.at(-1)?.end ?? 0
    const suspectLegacyPair = !movie.paired && displayEnd > 1_800_000 && Math.abs(sourceEnd - displayEnd) > displayEnd * 0.025
    return { title: movie.title, matchLines: validSource && !suspectLegacyPair ? movie.matchLines : [], displayLines: movie.displayLines,
      paired: validSource && movie.paired === true, displayKind: sourceOnly ? 'source' : movie.displayKind === 'translated' ? 'translated' : 'downloaded',
      cutChecked: movie.cutChecked === true, displayLanguage,
      edition: movie.edition && Object.hasOwn(editionLabels, movie.edition) ? movie.edition : undefined,
      releaseName: typeof movie.releaseName === 'string' ? movie.releaseName : undefined,
      ...(Object.hasOwn(originLabels, movie.origin ?? '') && { origin: movie.origin }),
      ...(movie.partial === true && { partial: true }) }
  } catch {
    return null
  }
}
