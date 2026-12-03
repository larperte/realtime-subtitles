// Download the display and calibration tracks for the selected movie.
import { serviceFetch } from '../service'
import { parseSubtitles, type SubLine } from '../srt/parse'
import { moveLines, playbackFit, similarTimeline } from '../srt/align'

import { HAS_SUB_REST } from '../config'
import { filmLength, movieLabel, OS_BASE, type MovieChoice } from './catalog'
import { editionLabels, releaseCut, type CutTag, type EditionSelection, type FilmEdition, type SubtitleFileOption } from './editions'
import { namesOnePart, uploadOrigin, type SourceOrigin } from './origin'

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
  /** Where the original-language text came from when it is shown or translated. */
  origin?: SourceOrigin
  /** Only part of the film could be found. */
  partial?: boolean
  /** Running time from the film catalogue; 0 when unknown. */
  filmMs?: number
}

/** Captions obtained from the user's copy of this movie and cut. */
interface PlaybackCaptions {
  language?: string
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
  if (!lines.every(line => line.start >= 0 && line.end > line.start)) return false
  return lines.filter(hasChineseRow).length / lines.length >= minRatio
}

function hasChineseRow({ text }: SubLine): boolean {
  return text.split(/\n|\s+[|/]\s+/).some(row => han.test(row) && !kana.test(row) && !hangul.test(row))
}

/**
 * Half a film (one disc of a two-disc upload, or Chinese that stops midway)
 * starts or ends far from the film's own start or end. Full files measured
 * here end after 78% of the running time or later; halves stop before 55%.
 */
export function coversFilm(lines: SubLine[], lang: string, filmMs = 0): boolean {
  const spoken = /^zh/i.test(lang) ? lines.filter(hasChineseRow) : lines
  if (!spoken.length) return false
  return !filmMs || (spoken[0].start <= filmMs * 0.35 && spoken.at(-1)!.start >= filmMs * 0.7)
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
  en: ['eng'], zh: ['zhs', 'zho', 'chi', 'zht', 'cht', 'zhc', 'zhe'], fr: ['fre', 'fra'],
  es: ['spa'], de: ['ger', 'deu'], ja: ['jpn'], ko: ['kor'], it: ['ita'], pt: ['por', 'pob'],
}
function languageCodes(lang: string, addon: boolean): string[] {
  const code = lang.toLowerCase().replace(/_/g, '-')
  // The service asks for parameters in alphabetical order.
  if (!addon) return code === 'zh' ? ['ze', 'zh-ca', 'zh-cn', 'zh-tw'] : [code]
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
  /** Upload number shared by the add-on and REST listings. */
  upload: string
  /** See uploadOrigin. */
  tier: number
  machine: boolean
  part: boolean
}
interface Track {
  candidate: Candidate
  lines: SubLine[]
  timingReference?: boolean
  partial?: boolean
  /** How closely it follows the playback copy, when one is known. */
  closeness?: number
}
/** Facts listed only by REST about an upload that the add-on also offers. */
type UploadNotes = Pick<Candidate, 'tier' | 'machine' | 'part'>
interface RestFiles { files: Candidate[]; notes: Map<string, UploadNotes> }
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
      fps: (Number(t.fpsMilli) || 0) / 1000, cut: releaseCut(release, filename, choice.title), download: t.url,
      upload: t.id || '', ...uploadOrigin({ release, filename }), part: namesOnePart(release, filename) }]
  }))
}

async function searchRestFiles(choice: MovieChoice, lang: string, allPages = false, signal?: AbortSignal): Promise<RestFiles> {
  const notes: RestFiles['notes'] = new Map()
  if (!HAS_SUB_REST) return { files: [], notes }
  const languages = languageCodes(lang, false)
  const params = new URLSearchParams({
    imdb_id: String(Number(choice.imdbId.slice(2))), languages: languages.join(','),
    order_by: 'download_count', order_direction: 'desc',
  })
  interface Row { attributes: {
    language?: string | null; fps?: number; release?: string | null; comments?: string | null; foreign_parts_only?: boolean
    legacy_subtitle_id?: number | string | null; hearing_impaired?: boolean; from_trusted?: boolean | null
    ai_translated?: boolean; machine_translated?: boolean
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
  const files = data.flatMap(({ attributes: a }): Candidate[] => {
    const file = a.files?.[0], language = a.language?.toLowerCase() ?? ''
    if (!languages.includes(language) || Number(a.feature_details?.imdb_id) !== Number(choice.imdbId.slice(2)) ||
        !file?.file_id) return []
    const release = a.release || '', filename = file.file_name || ''
    const comments = a.comments ?? ''
    const upload = String(a.legacy_subtitle_id ?? '')
    const several = a.files!.length > 1
    const foreignParts = Boolean(a.foreign_parts_only) || onlyForeignParts(release, filename, choice.title, comments)
    const origin = { ...uploadOrigin({ release, filename, comments, hearingImpaired: a.hearing_impaired,
      trusted: Boolean(a.from_trusted), aiTranslated: a.ai_translated, machineTranslated: a.machine_translated }),
      part: several || foreignParts || namesOnePart(release, filename) }
    if (upload) notes.set(upload, origin)
    if (several || foreignParts || seen.has(file.file_id)) return []
    seen.add(file.file_id)
    let cut = releaseCut(release, filename, choice.title)
    // This particular English track for Angels & Demons is labeled “Not
    // Extended” and follows the shorter release timeline. Its full cue timings
    // have been cross-checked against the Taiwanese R3DVD subtitles. Do not
    // infer a theatrical cut from negative wording for other uploads or films.
    if (cut === 'nonextended' && choice.imdbId === 'tt0808151' && file.file_id === 8336977 &&
        language === 'en' && /\bnot[ ._-]+extended\b/i.test(release)) cut = 'theatrical'
    return [{ id: 'rest:' + file.file_id, language, release, filename, fps: Number(a.fps) || 0, cut, download: file.file_id,
      upload, ...origin }]
  })
  return { files, notes }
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

async function downloadTrack(file: Candidate, lang: string, filmMs: Promise<number>, signal?: AbortSignal): Promise<Track | null> {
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
    if (!isValidSubtitleLanguage(lines, lang)) return null
    return { candidate: file, lines, partial: file.part || !coversFilm(lines, lang, await filmMs) }
  } catch {
    signal?.throwIfAborted()
    return null
  }
}

/** The track on the reference's timeline, or null when the two do not belong together. */
function fitTrack(track: Track, reference: Track, manual: boolean): Track | null {
  const end = track.lines.at(-1)!.end, otherEnd = reference.lines.at(-1)!.end
  if (Math.min(end, otherEnd) > 1_800_000) {
    if (Math.abs(end - otherEnd) > Math.max(end, otherEnd) * 0.025) return null
    const lengths = [track.lines.length, reference.lines.length]
    if (Math.min(...lengths) < Math.max(...lengths) * 0.2) return null
  }
  const a = track.candidate.cut, b = reference.candidate.cut
  if (a === 'conflict' || b === 'conflict' || (a !== 'unknown' && b !== 'unknown' && a !== b)) return null
  // Captions from the actual playback copy are a stronger reference than release labels.
  if (reference.timingReference) {
    const fit = playbackFit(track.lines, reference.lines)
    return fit && { ...track, lines: moveLines(track.lines, fit.shift), closeness: fit.closeness }
  }
  if (a === b && namedCut(a)) return track
  if (manual || a !== b || a === 'other') return similarTimeline(track.lines, reference.lines) ? track : null
  return track
}

const bilingualCodes = ['ze', 'zhe']

interface SearchLimits {
  /** Files to download at the same time, in ranked order. */
  together: number
  /** Files to try for each language code the service lists. */
  perCode: number
  total: number
}

async function bestTrack(files: Candidate[], refs: Candidate[], download: (file: Candidate) => Promise<Track | null>,
  limits: SearchLimits, reference?: Track, manual = false, signal?: AbortSignal): Promise<Track | null> {
  // Between equally good matches, plain Chinese comes before bilingual files,
  // people's work before machine translation, and whole films before one disc.
  const burden = (file: Candidate) => Number(bilingualCodes.includes(file.language)) + 2 * Number(file.machine) + 4 * Number(file.part)
  const tries = new Map<string, number>()
  const ranked = files.map(file => ({ file, rank: editionRank(file, refs) }))
    .filter(({ rank }) => !reference || rank >= 0)
    .sort((a, b) => Number(a.file.part) - Number(b.file.part) || b.rank - a.rank || burden(a.file) - burden(b.file))
    .filter(({ file }) => {
      const n = tries.get(file.language) ?? 0
      tries.set(file.language, n + 1)
      return n < limits.perCode
    }).slice(0, limits.total)
  for (let i = 0; i < ranked.length; i += limits.together) {
    signal?.throwIfAborted()
    let failure: unknown
    const tracks = await Promise.all(ranked.slice(i, i + limits.together).map(({ file }) => download(file).catch(error => {
      signal?.throwIfAborted()
      failure = error
      return null
    })))
    const fitted = tracks.flatMap(track => (track && (reference ? fitTrack(track, reference, manual) : track)) ?? [])
    if (fitted.length) return fitted.reduce((best, track) => (track.closeness ?? 0) > (best.closeness ?? 0) ? track : best)
    if (failure) throw failure
  }
  return null
}

/** Letters and characters actually spoken, without sound descriptions and song marks. */
function spokenAmount(lines: SubLine[]): number {
  return lines.reduce((sum, { text }) => sum + text.replace(/\[[^\]]*\]|\([^)]*\)|♪[^♪]*♪?/g, '').replace(/[^\p{L}\p{N}]/gu, '').length, 0)
}

function fileOption(file: Candidate, lang: string, index: number): SubtitleFileOption {
  const name = file.filename || file.release || ('字幕文件 ' + (index + 1))
  const release = file.release && file.filename && !file.filename.toLowerCase().includes(file.release.toLowerCase()) ? ' · ' + file.release : ''
  const cut = namedCut(file.cut) ? editionLabels[file.cut] : '剪辑未确认'
  const fps = file.fps ? ` · ${file.fps} fps` : ''
  const warning = (file.part ? ' · 可能只有一部分' : '') + (file.machine ? ' · AI 翻译' : '')
  return { id: file.id, language: lang, label: name + release + ' · ' + cut + fps + warning }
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
    const { files = [], notes } = rest[i] ?? {}
    const listed = addonCandidates(addon ?? [], lang, choice).map(file => ({ ...file, ...notes?.get(file.upload) }))
    return [...listed, ...files].flatMap((file, index) => {
      if (seen.has(file.id)) return []
      seen.add(file.id)
      return [fileOption(file, lang, index)]
    })
  })
}

const localCandidate: Candidate = { id: '', language: '', release: '', filename: '', fps: 0, cut: 'unknown', download: '',
  upload: '', tier: 0, machine: false, part: false }

function embeddedTrack(input: PlaybackCaptions, choice: MovieChoice, selectedCut: FilmEdition | null): Track {
  const language = input.language ?? 'en'
  const release = input.releaseName ?? ''
  const cut = releaseCut(release, '', choice.title)
  if (cut === 'conflict' || (selectedCut && namedCut(cut) && cut !== selectedCut) ||
      (cut === 'nonextended' && selectedCut === 'extended')) {
    throw new NoSubtitleTracksError('片源字幕与所选剪辑不一致')
  }
  if (!isValidSubtitleLanguage(input.lines, language) ||
      !input.lines.every((line, i) => Number.isFinite(line.start) && Number.isFinite(line.end) &&
        line.start >= 0 && line.end > line.start && (!i || line.start >= input.lines[i - 1].start))) {
    throw new NoSubtitleTracksError('片源字幕缺少有效的对白或时间码')
  }
  return { lines: input.lines, timingReference: true, candidate: { ...localCandidate, id: 'playback:' + language, language, release,
    cut: selectedCut && selectedCut !== 'auto' ? selectedCut : cut } }
}

function cachedTrack(movie: ResolvedMovie, lang: string, choice: MovieChoice): Track {
  const release = movie.releaseName ?? ''
  const cut = movie.edition && movie.edition !== 'auto' ? movie.edition : releaseCut(release, '', choice.title)
  return { lines: movie.displayLines, timingReference: movie.displayKind === 'source',
    candidate: { ...localCandidate, id: 'cache:' + lang, language: lang, release, cut } }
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
  const timer = setTimeout(cancel, 15_000)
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
  playback?: PlaybackCaptions): Promise<ResolvedMovie> {
  const selectedCut = typeof selection === 'string' && selection !== 'auto' ? selection : null
  const embedded = playback ? embeddedTrack(playback, choice, selectedCut) : null
  const cachedLang = cachedOriginal?.displayLanguage ?? sourceLang
  const cachedSource = !embedded && typeof selection === 'string' && cachedOriginal?.displayKind === 'source' &&
    (selection === 'auto' || cachedOriginal.edition === selection) && (cachedLang === sourceLang || cachedLang === 'en') &&
    isValidSubtitleLanguage(cachedOriginal.displayLines, cachedLang) ? cachedOriginal : null
  const original = embedded ?? (cachedSource && cachedTrack(cachedSource, cachedLang, choice))
  let display: Track | null = null
  if (embedded && typeof selection === 'string' && cachedOriginal?.displayKind === 'downloaded' && !cachedOriginal.partial &&
      isValidSubtitleLanguage(cachedOriginal.displayLines, targetLang)) {
    signal?.throwIfAborted()
    const cached = cachedTrack(cachedOriginal, targetLang, choice)
    display = fitTrack(cached, embedded, true)
    if (display) {
      const matchLines = sourceLang === embedded.candidate.language ? embedded.lines :
        sourceLang === targetLang ? display.lines : cachedOriginal.matchLines
      if (isValidSubtitleLanguage(matchLines, sourceLang) && playbackFit(matchLines, embedded.lines)?.shift === 0) {
        return { ...cachedOriginal, edition: selectedCut ?? cachedOriginal.edition, matchLines, displayLines: display.lines,
          paired: true, cutChecked: true, displayLanguage: targetLang }
      }
    }
  }
  const originalLanguage = embedded?.candidate.language ?? cachedLang
  let source = originalLanguage === sourceLang ? original : null
  if (!source && original && cachedSource && isValidSubtitleLanguage(cachedSource.matchLines, sourceLang) &&
      playbackFit(cachedSource.matchLines, original.lines)?.shift === 0) {
    source = { ...original, lines: cachedSource.matchLines }
  }
  let english = originalLanguage === 'en' ? original : null
  // Shown only when no complete file exists in any language.
  let partialDisplay: Track | null = null
  let partialSource: Track | null = null
  let filmMs = 0

  async function searchProviders(signal?: AbortSignal) {
    const length = filmLength(choice, signal).then(ms => filmMs = ms)
    const addon = await addonManifest(choice, signal).catch(error => {
      signal?.throwIfAborted()
      if (!HAS_SUB_REST && !embedded && !cachedOriginal) throw error
      return []
    })
    const rest = new Map<string, Promise<RestFiles>>()
    const downloads = new Map<string, Promise<Track | null>>()
    const addons = (lang: string) => addonCandidates(addon, lang, choice)
    const eligible = (files: Candidate[], cut: CutTag | null) => files.filter(file => file.cut !== 'conflict' && (!cut || file.cut === cut))

    function restSearch(lang: string, allPages = false) {
      const key = lang + (allPages ? ':all' : '')
      let list = rest.get(key)
      if (!list) {
        list = searchRestFiles(choice, lang, allPages, signal).catch(() => {
          signal?.throwIfAborted()
          return { files: [], notes: new Map() }
        })
        rest.set(key, list)
      }
      return list
    }
    const restFiles = async (lang: string, allPages = false) => (await restSearch(lang, allPages)).files

    function download(file: Candidate, lang: string) {
      let track = downloads.get(file.id)
      if (!track) {
        track = downloadTrack(file, lang, length, signal)
        downloads.set(file.id, track)
      }
      return track
    }

    // Ordinary playback checks the add-on and the first ranked REST page. Only
    // the file picker and a file explicitly chosen from it need the full catalog.
    async function findTrack(lang: string, refs: Candidate[], reference?: Track, strict = false, cut: CutTag | null = selectedCut) {
      // The actual playback timestamps can verify an unlabeled file immediately,
      // before an optional REST search or lookup of microphone calibration cues.
      const candidates = (files: Candidate[]) => cut && reference && reference === original ?
        [...eligible(files, cut), ...eligible(files, 'unknown')] : eligible(files, cut)
      const whole = async (file: Candidate) => {
        const track = await download(file, lang)
        if (track?.partial && !reference && lang === targetLang) partialDisplay ??= track
        return track?.partial ? null : track
      }
      const chinese = lang === targetLang
      // Add-on downloads are free. REST downloads count against a daily allowance.
      const timed = Boolean(reference?.timingReference)
      const addonLimits = { together: timed ? 4 : 1, perCode: chinese ? 8 : 3, total: chinese ? 24 : 6 }
      const restLimits = { together: timed ? 2 : 1, perCode: chinese ? 4 : 2, total: chinese ? 8 : 3 }
      const fromAddon = await bestTrack(candidates(addons(lang)), refs, whole, addonLimits, reference, strict, signal)
      if (fromAddon) return fromAddon
      signal?.throwIfAborted()
      const files = candidates(await restFiles(lang))
      if (files.length > 1 && !refs.length && chinese && sourceLang !== targetLang) {
        refs = eligible(await restFiles(sourceLang), cut)
      }
      return bestTrack(files, refs, whole, restLimits, reference, strict, signal).catch(() => {
        signal?.throwIfAborted()
        return null
      })
    }

    // The text to translate: official or CC uploads first, then trusted ones,
    // then the rest. Machine translations are never translated again.
    async function findOriginal(lang: string): Promise<Track | null> {
      const { files, notes } = await restSearch(lang)
      const listed = addons(lang).map(file => ({ ...file, ...notes.get(file.upload) }))
      const uploads = new Set(listed.map(file => file.upload))
      const ranked = eligible([...listed, ...files.filter(file => !file.upload || !uploads.has(file.upload))], selectedCut)
        .filter(file => !file.machine).sort((a, b) => Number(a.part) - Number(b.part) || b.tier - a.tier)
      // An exhausted REST allowance must not hide the add-on files.
      const load = (file: Candidate) => download(file, lang).catch(() => {
        signal?.throwIfAborted()
        return null
      })
      const free = ranked.filter(file => typeof file.download === 'string')
      const amounts = await Promise.all(free.slice(0, 3).map(async file => spokenAmount((await load(file))?.lines ?? [])))
      const enough = Math.max(0, ...amounts) / 2
      const allowed = new Set([...free.slice(0, 5), ...ranked.filter(file => typeof file.download === 'number').slice(0, 3)])
      for (const file of ranked) {
        if (!allowed.has(file)) continue
        signal?.throwIfAborted()
        const track = await load(file)
        if (!track) continue
        if (!track.partial && spokenAmount(track.lines) >= enough) return track
        partialSource ??= track
      }
      return null
    }

    if (typeof selection !== 'string') {
      if (![targetLang, sourceLang, 'en'].includes(selection.language)) throw new NoSubtitleTracksError()
      const findSelected = (files: Candidate[]) => files.find(file => file.id === selection.id)
      const exact = findSelected(addons(selection.language)) ?? findSelected(await restFiles(selection.language, true))
      let pinned = exact && await download(exact, selection.language)
      if (!pinned) throw new NoSubtitleTracksError('所选字幕文件已不可用')
      if (embedded) pinned = fitTrack(pinned, embedded, true)
      if (!pinned) throw new NoSubtitleTracksError('所选字幕与片源字幕时间轴不一致')
      if (selection.language === targetLang) display = pinned
      if (selection.language === sourceLang) source = embedded && sourceLang === originalLanguage ? embedded : pinned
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
        source = anchor ? await findTrack(sourceLang, [anchor.candidate], anchor, Boolean(original)) : await findOriginal(sourceLang)
      }
      if (!display && !source && !english && !embedded && sourceLang !== 'en' && targetLang !== 'en') {
        english = await findOriginal('en')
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
  const whole = display ?? embedded ?? english ?? source
  const chosen = whole ?? partialDisplay ?? partialSource as Track | null
  if (!chosen) throw new NoSubtitleTracksError('没有找到可用的原声或目标语言字幕文件')
  const downloaded = chosen === display || chosen === partialDisplay
  const originalText: SourceOrigin = chosen === embedded ? 'playback' :
    chosen === original ? cachedSource?.origin ?? 'unconfirmed' : chosen.candidate.tier === 2 ? 'official' : 'unconfirmed'
  return { title: movieLabel(choice), paired: Boolean(source), cutChecked: true,
    edition: selectedCut ?? (namedCut(chosen.candidate.cut) ? chosen.candidate.cut : source && namedCut(source.candidate.cut) ? source.candidate.cut : undefined),
    releaseName: chosen.candidate.release || chosen.candidate.filename || undefined,
    displayKind: downloaded ? 'downloaded' : 'source',
    displayLanguage: downloaded ? targetLang : chosen === embedded ? originalLanguage :
      chosen === english || !isValidSubtitleLanguage(chosen.lines, sourceLang) ? 'en' : sourceLang,
    ...(!downloaded && { origin: originalText }), ...(chosen.partial && { partial: true }), ...(filmMs && { filmMs }),
    matchLines: source?.lines ?? [], displayLines: chosen.lines }
}
