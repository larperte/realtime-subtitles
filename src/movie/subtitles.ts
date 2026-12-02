// Download the display and calibration tracks for the selected movie.
import { serviceFetch } from '../service'
import { parseSubtitles, type SubLine } from '../srt/parse'

import { HAS_SUB_REST } from '../config'
import { movieLabel, OS_BASE, type MovieChoice } from './catalog'
import { editionLabels, releaseCut, type CutTag, type EditionSelection, type FilmEdition, type SubtitleFileOption } from './editions'

export interface ResolvedMovie {
  title: string
  matchLines: SubLine[]
  displayLines: SubLine[]
  displayKind?: 'downloaded' | 'source' | 'translated'
  displayLanguage?: string
  paired?: boolean
  edition?: FilmEdition
  releaseName?: string
  cutChecked?: boolean
}

/** English captions obtained from the user's copy of this movie and cut. */
export interface PlaybackEnglishTrack {
  lines: SubLine[]
  releaseName?: string
}

export class NoSubtitleTracksError extends Error {}

/** Fetch a subtitle file from a URL and parse it (SRT or VTT auto-sniffed). */
async function loadSubtitlesFromUrl(url: string, signal?: AbortSignal): Promise<SubLine[]> {
  const res = await fetch(url, { method: 'GET', signal })
  if (!res.ok) throw new Error(`Subtitle fetch ${res.status}`)
  const lines = parseSubtitles(await res.text())
  if (lines.length === 0) throw new Error('No subtitle cues found in that file')
  return lines
}

const han = /\p{Script=Han}/u
const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u
const hangul = /\p{Script=Hangul}/u

/**
 * Kanji are shared with Chinese. Count cues with a Chinese row of their own,
 * including bilingual cues, while allowing occasional foreign names and signs.
 */
export function isValidChineseTrack(lines: SubLine[], minRatio = 0.2): boolean {
  if (lines.length === 0) return false
  let chineseCues = 0
  for (const line of lines) {
    if (!(line.start >= 0 && line.end > line.start)) return false
    const rows = line.text.split(/\n|\s+[|/]\s+/)
    if (rows.some(row => han.test(row) && !kana.test(row) && !hangul.test(row))) chineseCues++
  }
  return chineseCues / lines.length >= minRatio
}

export function isValidSubtitleLanguage(lines: SubLine[], lang: string): boolean {
  const code = lang.toLowerCase().split(/[-_]/)[0]
  if (code === 'zh') return isValidChineseTrack(lines)
  const script = code === 'ja' ? kana : code === 'ko' ? hangul : code === 'en' ? /[A-Za-z]{2}/ : null
  if (!script) return true
  return lines.length > 0 && lines.filter(line => script.test(line.text)).length / lines.length >= 0.2
}

// The add-on uses ISO 639-2 codes, and OpenSubtitles REST uses regional codes.
const addonLanguages: Record<string, string[]> = {
  en: ['eng'], zh: ['zhs', 'zho', 'chi', 'zht', 'cht'], fr: ['fre', 'fra'],
  es: ['spa'], de: ['ger', 'deu'], ja: ['jpn'], ko: ['kor'], it: ['ita'], pt: ['por', 'pob'],
}
function languageCodes(lang: string, addon: boolean): string[] {
  const code = lang.toLowerCase().replace(/_/g, '-')
  if (!addon) return code === 'zh' ? ['zh-cn', 'zh-tw'] : [code]
  if (/^zh-(tw|hk|hant)$/.test(code)) return ['zht', 'cht', 'chi', 'zho']
  return addonLanguages[code.split('-')[0]] ?? [code]
}

interface Candidate {
  id: string
  language: string
  release: string
  filename: string
  fps: number
  cut: CutTag
  download: string | number
}
interface Track { candidate: Candidate; lines: SubLine[]; timingReference?: boolean }
interface AddonTrack {
  id?: string; lang: string; url: string; fpsMilli?: number
  movieReleaseName?: string; subtitleFileName?: string
}

function onlyForeignParts(release: string, filename: string, title: string, comment = '') {
  const name = [release, filename].map(text => text.toLowerCase().replace(title.toLowerCase(), '')).join(' ')
  return /\b(?:forced|foreign[ ._-]+(?:parts?|speaking|only)|non[ ._-]english[ ._-]subtitles?)\b|僅外語|仅外语/i.test(name) ||
    /^(?:subtitles? for (?:the )?foreign speaking parts|(?:for )?foreign parts only)\b/i.test(comment.trim())
}

async function addonManifest(choice: MovieChoice, signal?: AbortSignal): Promise<AddonTrack[]> {
  const res = await fetch(`https://opensubtitles-v3.strem.io/subtitles/movie/${choice.imdbId}.json`, { signal })
  if (!res.ok) throw new Error(`Stremio HTTP ${res.status}`)
  const json = await res.json() as { subtitles: AddonTrack[] }
  return json.subtitles.filter(t => t.lang && t.url?.startsWith('https://'))
}

function addonCandidates(tracks: AddonTrack[], lang: string, choice: MovieChoice): Candidate[] {
  return languageCodes(lang, true).flatMap(code => tracks.filter(t => t.lang.toLowerCase() === code).flatMap(t => {
    const release = t.movieReleaseName || '', filename = t.subtitleFileName || ''
    if (onlyForeignParts(release, filename, choice.title)) return []
    return [{ id: 'addon:' + code + ':' + (t.id || t.url), language: code, release, filename,
      fps: (Number(t.fpsMilli) || 0) / 1000, cut: releaseCut(release, filename, choice.title), download: t.url }]
  }))
}

async function searchRestFiles(choice: MovieChoice, lang: string, allPages = false, signal?: AbortSignal): Promise<Candidate[]> {
  if (!HAS_SUB_REST) return []
  const languages = languageCodes(lang, false)
  const params = new URLSearchParams({
    imdb_id: String(Number(choice.imdbId.slice(2))), languages: languages.join(','),
    order_by: 'download_count', order_direction: 'desc',
  })
  interface Row { attributes: {
    language: string; fps?: number; release?: string; comments?: string; foreign_parts_only?: boolean
    feature_details?: { imdb_id?: number }; files?: { file_id: number; file_name?: string }[]
  } }
  const data: Row[] = []
  let totalPages = 1
  for (let page = 1; page <= totalPages; page++) {
    signal?.throwIfAborted()
    if (page > 1) params.set('page', String(page))
    try {
      const search = await serviceFetch(`${OS_BASE}/subtitles?${params}`, { signal })
      if (!search.ok) throw new Error(`字幕搜索 HTTP ${search.status}`)
      const result = await search.json() as { data: Row[]; total_pages?: number }
      if (!Array.isArray(result.data)) throw new Error('字幕搜索响应无效')
      if (!result.data.length) break
      data.push(...result.data)
      if (page === 1 && allPages && Number.isSafeInteger(result.total_pages)) totalPages = result.total_pages!
    } catch (error) {
      signal?.throwIfAborted()
      if (page === 1) throw error
      break
    }
  }
  const seen = new Set<number>()
  return data.flatMap(({ attributes: a }) => {
    const file = a.files?.[0], language = a.language.toLowerCase()
    if (!languages.includes(language) || Number(a.feature_details?.imdb_id) !== Number(choice.imdbId.slice(2)) ||
        a.foreign_parts_only || a.files?.length !== 1 || !file?.file_id) return []
    const release = a.release || '', filename = file.file_name || ''
    if (seen.has(file.file_id) || onlyForeignParts(release, filename, choice.title, a.comments)) return []
    seen.add(file.file_id)
    let cut = releaseCut(release, filename, choice.title)
    // This particular English track for Angels & Demons is labeled “Not
    // Extended” and follows the shorter release timeline. Its full cue timings
    // have been cross-checked against the Taiwanese R3DVD subtitles. Do not
    // infer a theatrical cut from negative wording for other uploads or films.
    if (cut === 'nonextended' && choice.imdbId === 'tt0808151' && file.file_id === 8336977 &&
        language === 'en' && /\bnot[ ._-]+extended\b/i.test(release)) cut = 'theatrical'
    return [{ id: 'rest:' + file.file_id, language, release, filename, fps: Number(a.fps) || 0, cut, download: file.file_id }]
  })
}

function namedCut(cut: CutTag): cut is Exclude<FilmEdition, 'auto'> {
  return cut === 'theatrical' || cut === 'extended' || cut === 'director'
}

function releaseKeys(file: Candidate): string[] {
  return [file.release, file.filename].filter(Boolean).map(text => text.toLowerCase()
    .replace(/\.(?:srt|vtt|ass)$/i, '').replace(/(?:[ ._-](?:eng|en|hi|chs|cht|zhs|zht|sdh))+$/i, '')
    .replace(/\band\b/g, '').replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean)
}

function editionRank(file: Candidate, refs: Candidate[]): number {
  if (!refs.length) return 0
  const keys = releaseKeys(file)
  return Math.max(...refs.map(ref => {
    if (file.fps && ref.fps && Math.abs(file.fps - ref.fps) > 0.05) return -1
    if (file.cut !== 'unknown' && ref.cut !== 'unknown' && file.cut !== ref.cut) return -1
    // Both full timelines have matched before. Try this upload pair first
    // to save a REST download; an unlabeled track still has to pass the
    // timeline check on every new resolution, including in the reverse direction.
    const verifiedPair = (ref.id === 'rest:4328586' && file.id === 'rest:8336977') ||
      (ref.id === 'rest:8336977' && file.id === 'rest:4328586')
    const sameRelease = releaseKeys(ref).some(key => keys.includes(key))
    return Number(Boolean(file.fps && ref.fps)) + (sameRelease ? 4 : 0) +
      (namedCut(file.cut) && file.cut === ref.cut ? 2 : 0) + (verifiedPair ? 8 : 0)
  }))
}

// Independent translations need not share a cue count. Sample both files'
// cue start times across the film before joining a manually chosen, unlabeled
// file to another release. One opening line, matching FPS, or a similar last
// time alone is insufficient evidence.
function similarTimeline(a: SubLine[], b: SubLine[]): boolean {
  if (Math.min(a.length, b.length) < 40 || Math.max(a.length, b.length) > 2 * Math.min(a.length, b.length)) return false
  const extent = Math.max(a.at(-1)!.end, b.at(-1)!.end)
  function coincidentTimes(from: SubLine[], to: SubLine[]) {
    const totals = [0, 0, 0, 0], hits = [0, 0, 0, 0]
    let j = 0
    for (const { start } of from) {
      const quarter = Math.min(3, Math.floor(4 * start / extent))
      totals[quarter]++
      while (j < to.length && to[j].start < start - 650) j++
      if (j < to.length && to[j].start <= start + 650) hits[quarter]++
    }
    return totals.every((total, quarter) => total >= 10 && hits[quarter] / total >= 0.70)
  }
  return coincidentTimes(a, b) && coincidentTimes(b, a)
}

/** A caption track from the actual playback copy is a stronger reference than release labels. */
export function matchesPlaybackTimeline(a: SubLine[], b: SubLine[]): boolean {
  if (a.length >= 3 && a.length === b.length && a.every((line, i) => line.start === b[i].start && line.end === b[i].end)) return true
  if (!a.length || !b.length) return false
  const aEnd = a.at(-1)!.end, bEnd = b.at(-1)!.end
  if (Math.abs(aEnd - bEnd) > Math.max(aEnd, bEnd) * 0.025) return false
  return similarTimeline(a, b)
}

async function downloadTrack(file: Candidate, lang: string, signal?: AbortSignal): Promise<Track | null> {
  signal?.throwIfAborted()
  let url = file.download
  if (typeof url === 'number') {
    const res = await serviceFetch(`${OS_BASE}/download`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file_id: url }), signal,
    })
    if ([401, 403, 429].includes(res.status)) throw new Error(`字幕下载 HTTP ${res.status}`)
    if (!res.ok) return null
    const { link } = await res.json() as { link?: string }
    if (!link) return null
    url = link
  }
  try {
    const lines = await loadSubtitlesFromUrl(url, signal)
    return isValidSubtitleLanguage(lines, lang) ? { candidate: file, lines } : null
  } catch {
    signal?.throwIfAborted()
    return null
  }
}

function fitsTimeline(track: Track, reference: Track, manual: boolean) {
  const end = track.lines.at(-1)!.end, otherEnd = reference.lines.at(-1)!.end
  if (Math.min(end, otherEnd) > 1_800_000) {
    if (Math.abs(end - otherEnd) > Math.max(end, otherEnd) * 0.025) return false
    const lengths = [track.lines.length, reference.lines.length]
    if (Math.min(...lengths) < Math.max(...lengths) * 0.2) return false
  }
  const a = track.candidate.cut, b = reference.candidate.cut
  if (a === 'conflict' || b === 'conflict' || (a !== 'unknown' && b !== 'unknown' && a !== b)) return false
  if (track.timingReference || reference.timingReference) {
    return matchesPlaybackTimeline(track.lines, reference.lines)
  }
  if (a === b && namedCut(a)) return true
  if (manual || a !== b || a === 'other') return similarTimeline(track.lines, reference.lines)
  return true
}

async function bestTrack(files: Candidate[], lang: string, refs: Candidate[], reference?: Track, manual = false, signal?: AbortSignal): Promise<Track | null> {
  const ranked = files.map(file => ({ file, rank: editionRank(file, refs) }))
    .filter(({ rank }) => !reference || rank >= 0).sort((a, b) => b.rank - a.rank)
  const attempts = new Map<string, number>()
  for (const { file } of ranked) {
    signal?.throwIfAborted()
    const n = attempts.get(file.language) ?? 0
    if (n >= 2) continue
    attempts.set(file.language, n + 1)
    const track = await downloadTrack(file, lang, signal)
    if (track && (!reference || fitsTimeline(track, reference, manual))) return track
  }
  return null
}

function fileOption(file: Candidate, lang: string, index: number): SubtitleFileOption {
  const name = file.filename || file.release || ('字幕文件 ' + (index + 1))
  const release = file.release && file.filename && !file.filename.toLowerCase().includes(file.release.toLowerCase()) ? ' · ' + file.release : ''
  const cut = namedCut(file.cut) ? editionLabels[file.cut] : '剪辑未确认'
  const fps = file.fps ? ` · ${file.fps} fps` : ''
  return { id: file.id, language: lang, label: name + release + ' · ' + cut + fps }
}

/** Metadata only: opening the file picker does not consume a subtitle download. */
export async function listSubtitleFiles(choice: MovieChoice, sourceLang: string, targetLang: string, signal?: AbortSignal): Promise<SubtitleFileOption[]> {
  const langs = [...new Set([targetLang, sourceLang, 'en'])]
  const [addon, rest] = await Promise.all([
    addonManifest(choice, signal).catch(() => null),
    Promise.all(langs.map(lang => HAS_SUB_REST ? searchRestFiles(choice, lang, true, signal).catch(() => null) : null)),
  ])
  signal?.throwIfAborted()
  if (!addon && rest.every(files => !files)) throw new Error('字幕源暂时不可用')
  const seen = new Set<string>()
  return langs.flatMap((lang, i) => {
    const files = rest[i] ?? []
    return [...addonCandidates(addon ?? [], lang, choice), ...files].flatMap((file, index) => {
      if (seen.has(file.id)) return []
      seen.add(file.id)
      return [fileOption(file, lang, index)]
    })
  })
}

function playbackTrack(input: PlaybackEnglishTrack, choice: MovieChoice, selectedCut: FilmEdition | null): Track {
  const release = input.releaseName ?? ''
  const cut = releaseCut(release, '', choice.title)
  if (cut === 'conflict' || (selectedCut && namedCut(cut) && cut !== selectedCut) ||
      (cut === 'nonextended' && selectedCut === 'extended')) {
    throw new NoSubtitleTracksError('原片英文字幕与所选剪辑不一致')
  }
  if (!isValidSubtitleLanguage(input.lines, 'en') ||
      !input.lines.every((line, i) => Number.isFinite(line.start) && Number.isFinite(line.end) &&
        line.start >= 0 && line.end > line.start && (!i || line.start >= input.lines[i - 1].start))) {
    throw new NoSubtitleTracksError('原片英文字幕缺少有效的英文对白或时间码')
  }
  return { lines: input.lines, timingReference: true, candidate: { id: 'playback:en', language: 'en', release, filename: '',
    fps: 0, cut: selectedCut && selectedCut !== 'auto' ? selectedCut : cut, download: '' } }
}

function cachedTrack(movie: ResolvedMovie, lang: string, choice: MovieChoice): Track {
  const release = movie.releaseName ?? ''
  const cut = movie.edition && movie.edition !== 'auto' ? movie.edition : releaseCut(release, '', choice.title)
  return { lines: movie.displayLines, timingReference: movie.displayKind === 'source', candidate: {
    id: 'cache:' + lang, language: lang, release, filename: '', fps: 0, cut, download: '' } }
}

// A local file is ready to play. Bound the total time spent on optional
// online tracks, including services that never finish responding.
async function withPlaybackDeadline(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<void>): Promise<void> {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const stopped = new Promise<void>(resolve => {
    controller.signal.addEventListener('abort', () => resolve(), { once: true })
  })
  const timer = setTimeout(cancel, 5000)
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    await Promise.race([stopped, run(controller.signal)])
    signal?.throwIfAborted()
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

export async function resolveChoice(choice: MovieChoice, sourceLang: string, targetLang: string,
  cachedOriginal?: ResolvedMovie, selection: EditionSelection = 'auto', signal?: AbortSignal,
  playbackEnglish?: PlaybackEnglishTrack): Promise<ResolvedMovie> {
  const selectedCut = typeof selection === 'string' && selection !== 'auto' ? selection : null
  const embedded = playbackEnglish ? playbackTrack(playbackEnglish, choice, selectedCut) : null
  const cachedLang = cachedOriginal?.displayLanguage ?? sourceLang
  const cachedSource = !embedded && typeof selection === 'string' && cachedOriginal?.displayKind === 'source' &&
    (selection === 'auto' || cachedOriginal.edition === selection) && (cachedLang === sourceLang || cachedLang === 'en') &&
    isValidSubtitleLanguage(cachedOriginal.displayLines, cachedLang) ? cachedOriginal : null
  const original = embedded ?? (cachedSource && cachedTrack(cachedSource, cachedLang, choice))
  let display: Track | null = null
  if (embedded && typeof selection === 'string' && cachedOriginal?.displayKind === 'downloaded' &&
      isValidSubtitleLanguage(cachedOriginal.displayLines, targetLang)) {
    signal?.throwIfAborted()
    const cached = cachedTrack(cachedOriginal, targetLang, choice)
    if (fitsTimeline(cached, embedded, true)) {
      display = cached
      const matchLines = sourceLang === 'en' ? embedded.lines : sourceLang === targetLang ? cached.lines : cachedOriginal.matchLines
      if (isValidSubtitleLanguage(matchLines, sourceLang) && matchesPlaybackTimeline(matchLines, embedded.lines)) {
        return { ...cachedOriginal, edition: selectedCut ?? cachedOriginal.edition, matchLines,
          paired: true, cutChecked: true, displayLanguage: targetLang }
      }
    }
  }
  const originalLanguage = embedded ? 'en' : cachedLang
  let source = originalLanguage === sourceLang ? original : null
  if (!source && original && cachedSource && isValidSubtitleLanguage(cachedSource.matchLines, sourceLang) &&
      matchesPlaybackTimeline(cachedSource.matchLines, original.lines)) {
    source = { ...original, lines: cachedSource.matchLines }
  }
  let english = originalLanguage === 'en' ? original : null

  async function searchProviders(signal?: AbortSignal) {
    const addon = await addonManifest(choice, signal).catch(error => {
      signal?.throwIfAborted()
      if (!HAS_SUB_REST && !embedded && !cachedOriginal) throw error
      return []
    })
    const rest = new Map<string, Promise<Candidate[]>>()
    const addons = (lang: string) => addonCandidates(addon, lang, choice)
    const eligible = (files: Candidate[], cut: CutTag | null) => files.filter(file => file.cut !== 'conflict' && (!cut || file.cut === cut))

    function restFiles(lang: string, allPages = false) {
      const key = lang + (allPages ? ':all' : '')
      let list = rest.get(key)
      if (!list) {
        list = searchRestFiles(choice, lang, allPages, signal).catch(() => {
          signal?.throwIfAborted()
          return []
        })
        rest.set(key, list)
      }
      return list
    }

    // Ordinary playback checks the add-on and the first ranked REST page. Only
    // the file picker and a file explicitly chosen from it need the full catalog.
    async function findTrack(lang: string, refs: Candidate[], reference?: Track, strict = false, cut: CutTag | null = selectedCut) {
      // The actual playback timestamps can verify an unlabeled file immediately,
      // before an optional REST search or lookup of microphone calibration cues.
      const candidates = (files: Candidate[]) => cut && reference && reference === original ?
        [...eligible(files, cut), ...eligible(files, 'unknown')] : eligible(files, cut)
      const fromAddon = await bestTrack(candidates(addons(lang)), lang, refs, reference, strict, signal)
      if (fromAddon) return fromAddon
      signal?.throwIfAborted()
      const files = candidates(await restFiles(lang))
      if (files.length > 1 && !refs.length && lang === targetLang && sourceLang !== targetLang) {
        refs = eligible(await restFiles(sourceLang), cut)
      }
      return bestTrack(files, lang, refs, reference, strict, signal).catch(() => {
        signal?.throwIfAborted()
        return null
      })
    }

    if (typeof selection !== 'string') {
      if (![targetLang, sourceLang, 'en'].includes(selection.language)) throw new NoSubtitleTracksError()
      const findSelected = (files: Candidate[]) => files.find(file => file.id === selection.id)
      const exact = findSelected(addons(selection.language)) ?? findSelected(await restFiles(selection.language, true))
      const pinned = exact && await downloadTrack(exact, selection.language, signal)
      if (!pinned) throw new NoSubtitleTracksError('所选字幕文件已不可用')
      if (embedded && !fitsTimeline(pinned, embedded, true)) throw new NoSubtitleTracksError('所选字幕与原片英文字幕时间轴不一致')
      if (selection.language === targetLang) display = pinned
      if (selection.language === sourceLang) source = sourceLang === 'en' && embedded ? embedded : pinned
      if (selection.language === 'en') english ??= pinned
      const anchor = embedded ?? pinned
      if (!display) display = await findTrack(targetLang, [anchor.candidate], anchor, true)
      if (!source && sourceLang !== targetLang) {
        source = sourceLang === 'en' && english ? english : await findTrack(sourceLang, [anchor.candidate], anchor, true)
      }
    } else {
      const refs = original ? [original.candidate] : eligible(addons(sourceLang), selectedCut)
      display ??= await findTrack(targetLang, refs, original ?? undefined, Boolean(original))
      if (!display && cachedSource) return
      const anchor = original ?? display
      if (sourceLang !== targetLang && !source) {
        source = await findTrack(sourceLang, anchor ? [anchor.candidate] : [], anchor ?? undefined, Boolean(original))
      }
      if (!display && !source && !english && sourceLang !== 'en' && targetLang !== 'en') {
        english = await findTrack('en', [])
      }
      if (selectedCut && !original) {
        // An identified cut can anchor an unlabeled file only when the timings
        // match throughout both tracks, including the verified R3DVD release.
        const reference = source ?? english
        if (!display && reference) display = await findTrack(targetLang, [reference.candidate], reference, true, 'unknown')
        const timeline = display ?? english
        if (!source && sourceLang !== targetLang && timeline) {
          source = await findTrack(sourceLang, [timeline.candidate], timeline, true, 'unknown')
        }
      }
    }
    signal?.throwIfAborted()
  }

  if (original && typeof selection === 'string') await withPlaybackDeadline(signal, searchProviders)
  else await searchProviders(signal)
  if (sourceLang === targetLang) source = display
  const chosen = display ?? english ?? source
  if (!chosen) throw new NoSubtitleTracksError('没有找到可用的原声或目标语言字幕文件')
  return { title: movieLabel(choice), paired: Boolean(source), cutChecked: true,
    edition: selectedCut ?? (namedCut(chosen.candidate.cut) ? chosen.candidate.cut : source && namedCut(source.candidate.cut) ? source.candidate.cut : undefined),
    releaseName: chosen.candidate.release || chosen.candidate.filename || undefined,
    displayKind: display ? 'downloaded' : 'source', displayLanguage: display ? targetLang : english ? 'en' : sourceLang,
    matchLines: source?.lines ?? [], displayLines: chosen.lines }
}
