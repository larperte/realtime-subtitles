import {
  waitForEvenAppBridge,
  TextContainerProperty,
  CreateStartUpPageContainer,
  RebuildPageContainer,
  TextContainerUpgrade,
  OsEventTypeList,
} from '@evenrealities/even_hub_sdk'
import { captureDialogue } from './asr/capture'
import { mountBetaAccess } from './betaAccess'
import { hasServiceAccess } from './service'
import { SpeechHttpError, transcribePcm } from './asr/stt'
import { translateTrack, translationConfigured, type TrackTranslation } from './translate/llm'
import { subtitleRows, wrapSubtitleRows } from './subtitles'
import {
  mountUi, setStatus, setSubtitle, setMode, registerCorrectAction, registerMoviePickHandler,
  enableCorrection, registerBilingualAction, registerPlaybackActions, setPlaybackControls,
  setBilingualButton, setCalibrationDetail, setMicLevel, registerDialogueLanguage, dialogueLanguageLabel, type Status,
  registerEditionActions, setSubtitleFiles, setEditionDetail, clearSubtitleHistory,
  registerPlaybackFileActions, setPlaybackFileDetail,
} from './ui'
import {
  BETA_ACCESS, HAS_STT,
  SUB_SOURCE,
  SUB_TARGET,
  TIMELINE_POLL_MS,
  DRIFT_WINDOW_MS,
} from './config'
import { parseTimecode, PlaybackClock } from './clock'
import { findActiveLine, formatClock, nextLineIndex } from './srt/timeline'
import type { SubLine } from './srt/parse'
import { findCalibrationPosition } from './srt/match'
import { resolveChoice, listSubtitleFiles, coversFilm, isValidChineseTrack, NoSubtitleTracksError, type ResolvedMovie } from './movie/subtitles'
import { editionLabels, type FilmEdition, type SubtitleFileOption } from './movie/editions'
import { originLabels } from './movie/origin'
import { cacheKey, saveSubtitles, loadSubtitles } from './cache'
import { readPlaybackTrack, loadPlaybackTrack, savePlaybackTrack, type PlaybackTrack } from './movie/playbackTrack'
import type { MovieChoice } from './movie/catalog'

let dialogueLanguage = SUB_SOURCE
mountUi(dialogueLanguage)

const bridge = await waitForEvenAppBridge()

// ── Glasses subtitle and status lines ─────────────────────────────────────
const subtitle = new TextContainerProperty({
  xPosition: 0,
  yPosition: 196,
  width: 576,
  height: 84,
  borderWidth: 0,
  borderColor: 5,
  paddingLength: 8,
  containerID: 1,
  containerName: 'subtitle',
  content: '请在手机上选片',
  isEventCapture: 1,
})
const calibration = new TextContainerProperty({
  xPosition: 0,
  yPosition: 148,
  width: 576,
  height: 44,
  borderWidth: 0,
  paddingLength: 8,
  containerID: 2,
  containerName: 'calibration',
  content: ' ',
  isEventCapture: 0,
})
const layout = { containerTotalNum: 2, textObject: [subtitle, calibration] }
const created = await bridge.createStartUpPageContainer(new CreateStartUpPageContainer(layout))
// A WebView reload can leave the previous page alive on the glasses. The
// host rejects a second startup request and requires the rebuild command.
const displayReady = created === 0 || (created === 1 &&
  await bridge.rebuildPageContainer(new RebuildPageContainer(layout)).catch(() => false))
if (!displayReady) {
  setStatus('error', '眼镜连接失败')
  console.error('Failed to create startup page', created)
}

// Serialize device writes while tracking subtitle and status text independently.
let renderTimer: number | null = null
let currentContent = subtitle.content ?? ' '
let calibrationNotice: string | null = null
let noticeTimer: number | undefined
let noticeVersion = 0
let renderQueue: Promise<void> = Promise.resolve()

function createTextWriter(container: TextContainerProperty, readContent: () => string) {
  let lastSent = container.content
  return (): Promise<boolean> => {
    const content = readContent()
    const result = renderQueue.then(async () => {
      if (cleanedUp || content !== readContent()) return false
      if (content === lastSent) return true
      const sent = await bridge.textContainerUpgrade(new TextContainerUpgrade({
        containerID: container.containerID, containerName: container.containerName, content,
      }))
      if (sent) lastSent = content
      return sent
    }).catch(error => {
      console.error('Glasses display update failed', error)
      return false
    })
    renderQueue = result.then(() => {})
    return result
  }
}

const writeSubtitle = createTextWriter(subtitle, () => currentContent)
const pauseLabel = '⏸暂停中'
// U+23F8 is blank in the G2 font. U+2161 draws the two pause bars on the glasses.
const writeNotice = createTextWriter(calibration, () => calibrationNotice ??
  (movie && clock.isRunning && clock.isPaused && !ended ? 'Ⅱ暂停中' : ' '))

function renderSubtitleNow(): Promise<boolean> {
  if (renderTimer !== null) window.clearTimeout(renderTimer)
  renderTimer = null
  return writeSubtitle()
}

function showOnGlasses(wrapped: string) {
  currentContent = wrapped || ' '
  if (renderTimer === null) renderTimer = window.setTimeout(renderSubtitleNow, 120)
}

function showCalibrationNotice(text: string | null, durationMs?: number): Promise<boolean> {
  const version = ++noticeVersion
  window.clearTimeout(noticeTimer)
  calibrationNotice = text
  const shown = writeNotice().then(sent => {
    if (sent || version !== noticeVersion || cleanedUp) return sent
    return writeNotice()
  })
  if (durationMs !== undefined) void shown.then(() => {
    if (version !== noticeVersion || cleanedUp) return
    noticeTimer = window.setTimeout(() => { void showCalibrationNotice(null) }, durationMs)
  })
  return shown
}

// The selected release changes only on an explicit pick from the phone.
let movie: ResolvedMovie | null = null
let selectedChoice: MovieChoice | null = null
let editionMode: FilmEdition | 'manual' = 'auto'
let subtitleFiles: SubtitleFileOption[] = []
let selectedFile: SubtitleFileOption | undefined
let stagedPlaybackFile: { file: File; filmId?: string } | undefined
let activeCacheKey = ''
let attachedTranslationKey = ''
type PlaybackAttachment = { track: PlaybackTrack | null; message?: string }
const playbackEdits = new Map<string, Promise<PlaybackAttachment>>()
let lookupVersion = 0
let subtitleRequest: AbortController | undefined
let cleanedUp = false
let ended = false
let stopAfterLastCue = true
const clock = new PlaybackClock()
let timelinePoll: number | null = null
let lastTimelineText: string | null = null
let bilingualPreferred = false
let translationRequest: AbortController | null = null
let translation: TrackTranslation | null = null
// Chinese for single lines of the current film while its translation is not
// complete. The other lines stay in the original language.
const translatedLines = new Map<string, string>()
let partlyTranslated = false
let correction: AbortController | null = null
const MOVIE_END_MARGIN_MS = 30_000
const PHONE_FEEDBACK_MS = 2000
let phoneNotice: 'correction' | 'track' | 'playback' | null = null
let phoneNoticeTimer: number | undefined

function clearPhoneNotice() {
  window.clearTimeout(phoneNoticeTimer)
  phoneNotice = null
}

function renderPlaybackStatus() {
  if (phoneNotice || !movie || !clock.isRunning || cleanedUp) return
  if (ended) setStatus('paused', '字幕已播完')
  else setStatus(clock.isPaused ? 'paused' : 'listening', clock.isPaused ? pauseLabel : '播放中', formatClock(clock.elapsed()))
}

function showPhoneNotice(owner: 'correction' | 'track' | 'playback', kind: Status, message: string, temporary = false) {
  if (owner === 'track' && (phoneNotice === 'correction' || phoneNotice === 'playback' || clock.isPaused)) return
  clearPhoneNotice()
  phoneNotice = owner
  setStatus(kind, message)
  if (temporary) phoneNoticeTimer = window.setTimeout(() => {
    clearPhoneNotice()
    renderPlaybackStatus()
  }, PHONE_FEEDBACK_MS)
}

function cancelCorrection() {
  if (correction && !correction.signal.aborted) {
    correction.abort()
    clearPhoneNotice()
    renderPlaybackStatus()
  }
  if (calibrationNotice !== null) void showCalibrationNotice(null)
}

function refreshCorrectionButton() {
  enableCorrection(displayReady && !cleanedUp && HAS_STT && hasServiceAccess() && Boolean(movie?.matchLines.length) && !correction)
}

function lineKey(line: SubLine) {
  return line.start + '\n' + line.text
}

function translationOf(line: SubLine) {
  return translatedLines.get(lineKey(line))
}

function refreshMode() {
  partlyTranslated = movie?.displayKind === 'source' && movie.displayLines.some(line => translationOf(line))
  if (!movie) return
  setMode(movie.displayKind !== 'source' ? 'timeline' : translation ? 'translating' : partlyTranslated ? 'partial' : 'sourcefile')
}

// Translate the lines on screen first.
function focusTranslation() {
  if (movie && translation) translation.focus(nextLineIndex(movie.displayLines, clock.elapsed()))
}

function hasBilingualTracks() {
  const distinctLanguages = dialogueLanguage.toLowerCase().split(/[-_]/)[0] !== SUB_TARGET.toLowerCase().split(/[-_]/)[0]
  return Boolean(movie?.matchLines.length && (movie.displayKind !== 'source' || partlyTranslated) && distinctLanguages)
}

function refreshBilingualButton() {
  const available = !cleanedUp && hasBilingualTracks()
  setBilingualButton(available, available && bilingualPreferred)
}

function refreshPlaybackControls() {
  const available = Boolean(movie) && !cleanedUp
  setPlaybackControls(available, available && ended ? '重新播放' : available && clock.isPaused ? '恢复播放' : '暂停播放')
}

function lastCueEnd(active: ResolvedMovie) {
  return Math.max(active.displayLines.at(-1)?.end ?? 0, active.matchLines.at(-1)?.end ?? 0)
}

function startPolling() {
  if (timelinePoll === null) timelinePoll = window.setInterval(tickTimeline, TIMELINE_POLL_MS)
}

function stopPolling() {
  if (timelinePoll !== null) window.clearInterval(timelinePoll)
  timelinePoll = null
}

function tickTimeline(refreshPaused = false) {
  if (!movie || !clock.isRunning || (clock.isPaused && !refreshPaused)) return
  const elapsed = clock.elapsed()
  const line = findActiveLine(movie.displayLines, elapsed)
  const translated = line && movie.displayKind === 'source' ? translationOf(line) : undefined
  const displayText = translated ?? line?.text ?? ''
  const hasOriginal = hasBilingualTracks() && (movie.displayKind !== 'source' || Boolean(translated))
  const bilingual = bilingualPreferred && hasOriginal
  const original = hasOriginal && (bilingual || displayText.includes('\n')) ?
    findActiveLine(movie.matchLines, elapsed)?.text ?? '' : ''
  const rows = subtitleRows(displayText, original, bilingual)
  const text = rows.join('\n')
  if (text !== lastTimelineText) {
    lastTimelineText = text
    showOnGlasses(wrapSubtitleRows(rows))
    setSubtitle(`[${formatClock(elapsed)}] ${movie.title}`, text)
  }
  if (stopAfterLastCue && !clock.isPaused && elapsed > lastCueEnd(movie) + MOVIE_END_MARGIN_MS) {
    clock.pause()
    stopPolling()
    ended = true
    refreshPlaybackControls()
  }
  renderPlaybackStatus()
}

function selectionKey() {
  return selectedFile && editionMode === 'manual' ? 'file:' + selectedFile.id : editionMode
}

function changePlaybackFile(filmId: string, edition: string, file: File | null) {
  const key = JSON.stringify([filmId, edition])
  const write = Promise.resolve(playbackEdits.get(key)).then(async previous => {
    let track: PlaybackTrack | null
    try {
      track = file ? await readPlaybackTrack(file) : null
    } catch (error) {
      return { track: previous ? previous.track : await loadPlaybackTrack(bridge, filmId, edition),
        message: error instanceof Error ? error.message : '无法读取字幕文件' }
    }
    const saved = await savePlaybackTrack(bridge, filmId, edition, track)
    return { track, message: saved ? undefined : '本次选择仅在当前会话生效' }
  })
  playbackEdits.set(key, write)
  void write.then(result => {
    if (!result.message && playbackEdits.get(key) === write) playbackEdits.delete(key)
  })
}

// Chinese that can stay on the glasses while an original track in another
// language is looked up.
function withoutOriginal(track: ResolvedMovie | null): ResolvedMovie | null {
  return track && track.displayKind !== 'source' ? { ...track, matchLines: [], paired: false } : null
}

/**
 * Find and play the subtitles of a film. `shown` stays on the glasses until
 * they are ready, when the film is already playing.
 */
async function chooseMovie(choice: MovieChoice, keepPosition = false, shown: ResolvedMovie | null = null) {
  if (cleanedUp) return
  if (choice.imdbId !== selectedChoice?.imdbId) {
    if (stagedPlaybackFile?.filmId && stagedPlaybackFile.filmId !== choice.imdbId) stagedPlaybackFile = undefined
    selectedFile = undefined
    subtitleFiles = []
  }
  const keepClock = keepPosition && selectedChoice?.imdbId === choice.imdbId && clock.isRunning
  const previousDisplay = keepClock ? shown : null
  // An unchanged track can go on being translated while another one is prepared.
  const unchanged = previousDisplay !== null && previousDisplay === movie
  const sourceLang = dialogueLanguage
  const edition = editionMode === 'manual' ? selectedFile : editionMode
  if (choice.imdbId !== selectedChoice?.imdbId) translatedLines.clear()
  selectedChoice = choice
  setCalibrationDetail('')
  if (unchanged) setPlaybackFileDetail('正在准备字幕…', false)
  else {
    activeCacheKey = ''
    attachedTranslationKey = ''
    setEditionDetail('')
    setPlaybackFileDetail(stagedPlaybackFile?.file.name ?? '', Boolean(stagedPlaybackFile))
  }
  const version = ++lookupVersion
  subtitleRequest?.abort()
  subtitleRequest = new AbortController()
  const { signal } = subtitleRequest
  cancelCorrection()
  clearPhoneNotice()
  if (!unchanged) cancelTranslation()
  if (!keepClock) {
    clock.stop()
    stopPolling()
    ended = false
    stopAfterLastCue = true
  }
  movie = previousDisplay
  void showCalibrationNotice(null)
  refreshPlaybackControls()
  if (!unchanged) lastTimelineText = null
  refreshBilingualButton()
  refreshCorrectionButton()
  if (previousDisplay) {
    refreshMode()
    tickTimeline(true)
  } else {
    setMode('loading')
    setStatus('connecting', '')
    setSubtitle('', '')
    showOnGlasses(edition ? '正在加载字幕…' : '请在手机上选字幕文件')
  }
  if (!edition) {
    setMode('pickfile')
    setSubtitleFiles([], '正在查找字幕文件…')
    try {
      const files = await listSubtitleFiles(choice, sourceLang, SUB_TARGET, signal)
      if (version !== lookupVersion) return
      subtitleFiles = files
      setSubtitleFiles(files, files.length ? '请选择字幕文件' : '没有可选字幕文件')
      if (!files.length) setEditionDetail('暂未找到这部影片的字幕文件。')
    } catch {
      if (version !== lookupVersion) return
      setSubtitleFiles([], '字幕文件列表加载失败')
      setEditionDetail('字幕源暂时不可用，请稍后重新选择「手选字幕文件」。')
    }
    return
  }
  try {
    const editionKey = selectionKey()
    if (stagedPlaybackFile) {
      changePlaybackFile(choice.imdbId, editionKey, stagedPlaybackFile.file)
      stagedPlaybackFile = undefined
    }
    const edit = playbackEdits.get(JSON.stringify([choice.imdbId, editionKey]))
    const { track, message }: PlaybackAttachment = edit ? await edit :
      { track: await loadPlaybackTrack(bridge, choice.imdbId, editionKey) }
    if (version !== lookupVersion) return
    const showFileDetail = (note = message) =>
      setPlaybackFileDetail([track?.releaseName, note].filter(Boolean).join(' · '), Boolean(track))
    const baseKey = cacheKey(choice.imdbId, SUB_TARGET, sourceLang, editionKey)
    const key = baseKey + (track ? '/' + track.fingerprint : '')
    const translationKey = track ? cacheKey(choice.imdbId, SUB_TARGET, undefined, editionKey) + '/playback/' + track.fingerprint : ''
    // A refused file changes nothing, so the subtitles already match the selection,
    // unless a lookup for another dialogue language was still under way.
    if (unchanged && message && key === activeCacheKey && movie?.matchLines.length) {
      showFileDetail()
      return
    }
    showFileDetail(unchanged ? message ?? '正在准备字幕…' : message)
    if (!unchanged) {
      activeCacheKey = key
      attachedTranslationKey = translationKey
    }
    const cached = await loadSubtitles(bridge, key, SUB_TARGET, sourceLang)
    if (version !== lookupVersion) return
    let active = cached
    if (!cached?.cutChecked || cached.displayKind === 'source' ||
        (cached.displayKind === 'downloaded' && (cached.partial || !cached.paired || !cached.matchLines.length))) {
      try {
        const existing = !cached && track ? await loadSubtitles(bridge, baseKey, SUB_TARGET, sourceLang) : null
        if (version !== lookupVersion) return
        const prior = cached ?? (existing?.displayKind === 'downloaded' ? existing : undefined)
        const resolved = await resolveChoice(choice, sourceLang, SUB_TARGET, prior, edition, signal, track ?? undefined)
        // Keep Chinese that is already here, unless it covers only part of the film.
        active = cached?.displayKind === 'downloaded' && resolved.displayKind === 'source' && !cached.partial &&
          coversFilm(cached.displayLines, SUB_TARGET, resolved.filmMs) ? cached : resolved
      } catch (error) {
        active = cached ?? movie
        if (!active) throw error
      }
    }
    if (version !== lookupVersion || !active) return
    const kept = active === movie
    if (unchanged) {
      if (kept) {
        showFileDetail(message ?? '新字幕加载失败，仍显示原来的字幕')
        return
      }
      showFileDetail()
      cancelTranslation()
      clearSubtitleHistory()
      activeCacheKey = key
      attachedTranslationKey = translationKey
    }
    movie = active
    if (keepClock && clock.isPaused) void writeNotice()
    const cutLabel = active.edition && active.edition !== 'auto' ? editionLabels[active.edition] : '版本未标注'
    const lastCue = active.displayLines.at(-1)
    const release = active.releaseName || (typeof edition === 'object' ? edition.label : '')
    setEditionDetail([cutLabel, release, lastCue && '末条字幕 ' + formatClock(lastCue.end),
      active.displayKind !== 'downloaded' && '翻译原文：' + originLabels[active.origin ?? 'unconfirmed'],
      active.partial && '只找到部分字幕'].filter(Boolean).join(' · '))
    refreshMode()
    refreshBilingualButton()
    if (!keepClock) clock.start()
    refreshPlaybackControls()
    refreshCorrectionButton()
    if (!active.matchLines.length) setCalibrationDetail(`没有找到与当前版本匹配的${dialogueLanguageLabel()}字幕，无法用对白校正。可输入时间码跳转。`)
    if (!clock.isPaused) startPolling()
    lastTimelineText = null
    tickTimeline(true)
    // Saving a whole film can take seconds, so the translation does not wait for it.
    const original = active
    const saving = Promise.resolve().then(() => original === cached || kept || saveSubtitles(bridge, key, original))
    if (active.displayKind === 'source') void prepareTranslatedTrack(active, key, saving)
    const saved = await saving
    if (version !== lookupVersion) return
    if (!saved) showPhoneNotice('track', 'error', '字幕未保存', true)
  } catch (error) {
    if (version !== lookupVersion) return
    if (unchanged) {
      setPlaybackFileDetail('新字幕加载失败，仍显示原来的字幕', false)
      return
    }
    setMode('unavailable')
    setStatus('error', error instanceof NoSubtitleTracksError ? '' : '字幕加载失败')
    if (typeof edition === 'object') setEditionDetail('这个字幕文件暂时不可用，请选择其他文件。')
    else if (edition !== 'auto' && error instanceof NoSubtitleTracksError) {
      setEditionDetail(`没有找到可确认属于${editionLabels[edition]}的字幕，可选择「手选字幕文件」。`)
    }
    showOnGlasses('暂无字幕')
  }
}

function cancelTranslation() {
  translationRequest?.abort()
  translationRequest = null
  translation = null
}

/** Show and save a translation of the whole track, once `saving` the original has ended. */
async function prepareTranslatedTrack(active: ResolvedMovie, key: string, saving: Promise<unknown> = Promise.resolve()) {
  if (translationRequest) return
  const request = new AbortController()
  translationRequest = request
  const sharedKey = attachedTranslationKey
  const current = () => !request.signal.aborted && movie === active
  try {
    // A change of microphone language can need a different calibration track.
    // The Chinese translation of this exact attached file can play offline.
    const shared = sharedKey ? await loadSubtitles(bridge, sharedKey, SUB_TARGET) : null
    if (!current()) return
    const reuse = shared?.displayKind === 'translated' && shared.displayLines.length === active.displayLines.length &&
      shared.displayLines.every((line, i) => line.start === active.displayLines[i].start && line.end === active.displayLines[i].end)
    let displayLines = reuse ? shared.displayLines : undefined
    if (!displayLines) {
      if (!hasServiceAccess()) return
      const hasTranslator = await translationConfigured()
      if (!current()) return
      if (!hasTranslator) {
        showPhoneNotice('track', 'listening', '翻译未配置', true)
        return
      }
      const lines = active.displayLines
      translation = translateTrack(active.title, lines, nextLineIndex(lines, clock.elapsed()), (first, texts) => {
        if (!current()) return
        const piece = texts.map((text, n) => ({ ...lines[first + n], text }))
        if (/^zh/i.test(SUB_TARGET) && !isValidChineseTrack(piece)) return
        for (const [n, { text }] of piece.entries()) translatedLines.set(lineKey(lines[first + n]), text)
        refreshMode()
        refreshBilingualButton()
        tickTimeline(true)
      }, request.signal)
      refreshMode()
      displayLines = await translation.done
      if (!current()) return
    }
    if (/^zh/i.test(SUB_TARGET) && !isValidChineseTrack(displayLines)) throw new Error('译文语言与目标不符')
    const complete: ResolvedMovie = { ...active, displayLines, displayLanguage: SUB_TARGET, displayKind: 'translated' }
    movie = complete
    translation = null
    refreshMode()
    refreshBilingualButton()
    const saves = [saving.then(() => saveSubtitles(bridge, key, complete))]
    if (sharedKey && !reuse) saves.push(saveSubtitles(bridge, sharedKey, { ...complete, matchLines: [], paired: false }))
    lastTimelineText = null
    if (!reuse) showPhoneNotice('track', clock.isPaused ? 'paused' : 'listening', '翻译完成', true)
    tickTimeline(true)
    if ((await Promise.all(saves)).includes(false) && movie === complete) showPhoneNotice('track', 'error', '字幕未保存', true)
  } catch {
    if (!request.signal.aborted && movie === active) showPhoneNotice('track', 'error', '翻译失败', true)
  } finally {
    if (translationRequest === request) {
      translationRequest = null
      translation = null
      refreshMode()
    }
  }
}

// Serialize device commands so an old capture cannot close a new one. An
// initial close also releases any recording left by a hot-reloaded client.
let micCommand: Promise<unknown> = displayReady ? bridge.audioControl(false).catch(() => undefined) : Promise.resolve()
function controlMic(enabled: boolean): Promise<boolean> {
  const command = micCommand.then(() => bridge.audioControl(enabled))
  micCommand = command.catch(() => undefined)
  return command
}

function isEvenSimulatorBridge(): boolean {
  const host = window as Window & {
    __TAURI__?: { core?: { invoke?: unknown } }
    flutterBridge?: unknown
    flutter_inappwebview?: unknown
  }
  return typeof host.__TAURI__?.core?.invoke === 'function' &&
    Boolean(host.flutterBridge) && host.flutterBridge === host.flutter_inappwebview
}

async function tryCloseMic(): Promise<boolean> {
  try {
    if (await controlMic(false)) return true
    if (!isEvenSimulatorBridge()) return false
    // Simulator 0.7.3 returns the new mic state. Even silent input produces
    // a PCM frame every 100 ms, so check that delivery actually stopped.
    return await new Promise<boolean>(resolve => {
      let receivedFrame = false
      const unsubscribe = bridge.onEvenHubEvent(event => {
        if (event.audioEvent?.audioPcm?.byteLength) receivedFrame = true
      })
      window.setTimeout(() => {
        unsubscribe()
        resolve(!receivedFrame)
      }, 350)
    })
  } catch {
    return false
  }
}

class MicrophoneError extends Error {
  constructor(message: string, readonly detail: string) { super(message) }
}

function sampleReceipt(receivedMs: number) {
  return receivedMs > 0
    ? `已收到眼镜传来的 ${(receivedMs / 1000).toFixed(1)} 秒音频。`
    : '眼镜已确认开麦，手机未收到音频包。'
}

function showUnclearDialogue(receipt: string, lowVolume: boolean, detail: string) {
  const message = lowVolume ? '请放大音量再试' : '未听清对白'
  setCalibrationDetail(receipt + detail + (lowVolume ? '请放大音量再试。' : ''))
  showPhoneNotice('correction', 'listening', message, true)
  void showCalibrationNotice(lowVolume ? message : '没有听到清晰对白', 1500)
}

async function sampleCorrection(signal: AbortSignal) {
  let closing: Promise<boolean> | undefined
  const close = () => closing ??= tryCloseMic()
  let opened = false
  let receivedMs = 0
  signal.addEventListener('abort', close, { once: true })
  try {
    opened = await controlMic(true).catch(() => false)
    if (!opened) throw new MicrophoneError('麦克风未开启', '已请求开启眼镜麦克风，设备未确认开启。请检查眼镜连接和此应用的眼镜麦克风权限。')
    if (signal.aborted) return null
    showPhoneNotice('correction', 'connecting', '采样中')
    setMicLevel(0)
    const clip = await captureDialogue(bridge, clock, signal, setMicLevel)
    receivedMs = clip.receivedMs
    if (signal.aborted) return null
    close()
    setMicLevel(null)
    showPhoneNotice('correction', 'connecting', '校正字幕中')
    await showCalibrationNotice('采样完成校正字幕中')
    return clip
  } finally {
    setMicLevel(null)
    signal.removeEventListener('abort', close)
    if (!await close() && !await tryCloseMic() && opened) {
      throw new MicrophoneError('未能确认关麦', sampleReceipt(receivedMs) + '已两次请求关麦，设备未确认。此次采样未上传。')
    }
  }
}

async function correctSubtitles() {
  if (!displayReady || cleanedUp || correction || !HAS_STT || !hasServiceAccess() || !movie?.matchLines.length) return
  const lines = movie.matchLines
  const sourceLang = dialogueLanguage
  const request = new AbortController()
  const { signal } = request
  correction = request
  setCalibrationDetail('')
  let receipt = ''
  refreshCorrectionButton()
  showPhoneNotice('correction', 'connecting', '开启麦克风中')
  try {
    const shown = await showCalibrationNotice('采样中')
    if (signal.aborted) return
    if (!shown) {
      setCalibrationDetail('眼镜未确认显示「采样中」，此次未请求开麦。')
      showPhoneNotice('correction', 'error', '眼镜提示未显示', true)
      void showCalibrationNotice(null)
      return
    }
    const clip = await sampleCorrection(signal)
    if (!clip || signal.aborted) return
    receipt = sampleReceipt(clip.receivedMs)
    if (!clip.receivedAudio) {
      setCalibrationDetail(receipt)
      showPhoneNotice('correction', 'error', '未收到麦克风音频', true)
      void showCalibrationNotice('未收到麦克风音频', 1000)
      return
    }
    if (!clip.audio) {
      showUnclearDialogue(receipt, clip.lowVolume, '未检测到持续的声音，此次采样未上传。')
      return
    }
    const speech = await transcribePcm(clip.audio.bytes, signal, sourceLang)
    if (signal.aborted) return
    if (!speech.text || (speech.confidence !== undefined && speech.confidence < 0.5)) {
      showUnclearDialogue(receipt, clip.lowVolume, '未能清楚识别这段对白。')
      return
    }
    const playbackAtSpeech = clip.audio.playbackAtWord(speech.firstWordMs)
    const position = findCalibrationPosition(lines, speech.text, playbackAtSpeech, DRIFT_WINDOW_MS)
    if (position === null) {
      if (clip.lowVolume) {
        showUnclearDialogue(receipt, true, '眼镜收到的对白音量偏低。')
        return
      }
      setCalibrationDetail(receipt + '已识别出对白，但未在本片原声字幕中找到对应位置。')
      showPhoneNotice('correction', 'listening', '未匹配到字幕', true)
      void showCalibrationNotice('未匹配到字幕', 1000)
      return
    }
    clock.nudge(position - playbackAtSpeech)
    focusTranslation()
    stopAfterLastCue = true
    if (ended) {
      ended = false
      clock.resume()
      startPolling()
      refreshPlaybackControls()
    }
    tickTimeline(true)
    void renderSubtitleNow()
    showPhoneNotice('correction', 'listening', '校正完成', true)
    void showCalibrationNotice('校正完成', 1000)
  } catch (error) {
    if (!signal.aborted) {
      const message = error instanceof MicrophoneError ? error.message : '语音识别失败'
      const detail = error instanceof MicrophoneError ? error.detail : receipt +
        (error instanceof SpeechHttpError ? `语音服务返回 HTTP ${error.status}。` : '未取得识别结果，请确认手机联网后重试。')
      setCalibrationDetail(detail)
      showPhoneNotice('correction', 'error', message, true)
      void showCalibrationNotice(message, 1500)
    }
  } finally {
    if (correction === request) correction = null
    refreshCorrectionButton()
  }
}

function toggleControl() {
  if (!movie || cleanedUp) return
  if (ended) {
    playFrom(0)
    return
  }
  cancelCorrection()
  clearPhoneNotice()
  if (clock.isPaused) {
    clock.resume()
    startPolling()
    showPhoneNotice('playback', 'listening', '已恢复播放', true)
    void showCalibrationNotice('已恢复播放', PHONE_FEEDBACK_MS)
  } else {
    clock.pause()
    stopPolling()
    void showCalibrationNotice(null)
  }
  refreshPlaybackControls()
  tickTimeline(true)
  void renderSubtitleNow()
}

function playFrom(position: number) {
  if (!movie || cleanedUp) return
  cancelCorrection()
  clearPhoneNotice()
  ended = false
  // A subtitle file can end before the film's credits. An explicit seek
  // beyond its last cue keeps the film clock running through the silence.
  stopAfterLastCue = position < lastCueEnd(movie)
  clock.seek(position)
  focusTranslation()
  void showCalibrationNotice(null)
  refreshPlaybackControls()
  startPolling()
  lastTimelineText = null
  tickTimeline()
  void renderSubtitleNow()
}

function seekToTimecode(text: string) {
  const position = parseTimecode(text)
  if (position === null || !movie || cleanedUp) return false
  playFrom(position)
  return true
}

function cleanup() {
  if (cleanedUp) return
  cleanedUp = true
  refreshPlaybackControls()
  refreshBilingualButton()
  lookupVersion++
  subtitleRequest?.abort()
  cancelCorrection()
  clearPhoneNotice()
  cancelTranslation()
  refreshCorrectionButton()
  if (renderTimer !== null) window.clearTimeout(renderTimer)
  stopPolling()
  clock.stop()
  unsubscribe()
}

// Reads the event type out of one envelope. CLICK_EVENT is 0 and protobuf omits
// zero-value fields, so the default is resolved INSIDE the envelope check.
function eventTypeOf(envelope?: { eventType?: OsEventTypeList }): OsEventTypeList | null {
  if (!envelope) return null
  return envelope.eventType ?? OsEventTypeList.CLICK_EVENT
}

const unsubscribe = bridge.onEvenHubEvent(event => {
  const sysType = eventTypeOf(event.sysEvent)
  const textType = eventTypeOf(event.textEvent)

  if (sysType === OsEventTypeList.DOUBLE_CLICK_EVENT || textType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
    cancelCorrection()
    bridge.shutDownPageContainer(1)
    return
  }
  if (sysType === OsEventTypeList.CLICK_EVENT || textType === OsEventTypeList.CLICK_EVENT) {
    toggleControl()
    return
  }
  if (sysType === OsEventTypeList.SYSTEM_EXIT_EVENT || sysType === OsEventTypeList.ABNORMAL_EXIT_EVENT) {
    cleanup()
  }
})

window.addEventListener('beforeunload', cleanup)
document.addEventListener('visibilitychange', () => {
  if (document.hidden) cancelCorrection()
})
setMode('idle')
if (displayReady) setStatus('paused', '')
if (BETA_ACCESS) await mountBetaAccess(bridge, () => {
  if (cleanedUp) return
  refreshCorrectionButton()
  if (!hasServiceAccess()) {
    cancelCorrection()
    cancelTranslation()
    refreshMode()
  } else if (activeCacheKey && movie?.displayKind === 'source' && !translationRequest) {
    void prepareTranslatedTrack(movie, activeCacheKey)
  } else if (selectedChoice && !movie?.matchLines.length) {
    void chooseMovie(selectedChoice, true, withoutOriginal(movie))
  }
})
registerCorrectAction(correctSubtitles)
registerPlaybackActions(toggleControl, seekToTimecode)
registerBilingualAction(() => {
  if (cleanedUp || !hasBilingualTracks()) return
  bilingualPreferred = !bilingualPreferred
  refreshBilingualButton()
  lastTimelineText = null
  tickTimeline(true)
})
registerDialogueLanguage(language => {
  if (language === dialogueLanguage || cleanedUp) return
  dialogueLanguage = language
  if (editionMode === 'manual') {
    selectedFile = undefined
    subtitleFiles = []
  }
  if (selectedChoice) void chooseMovie(selectedChoice, true, editionMode !== 'manual' ? withoutOriginal(movie) : null)
})
registerEditionActions(mode => {
  if (cleanedUp || mode === editionMode) return
  editionMode = mode
  selectedFile = undefined
  subtitleFiles = []
  clearSubtitleHistory()
  if (selectedChoice) void chooseMovie(selectedChoice, true)
  else if (mode === 'manual') setSubtitleFiles([], '请先选片')
}, id => {
  const file = subtitleFiles.find(option => option.id === id)
  if (!file || !selectedChoice || cleanedUp || editionMode !== 'manual') return
  selectedFile = file
  clearSubtitleHistory()
  void chooseMovie(selectedChoice, true)
})
registerMoviePickHandler(choice => { void chooseMovie(choice) })
registerPlaybackFileActions(file => {
  if (cleanedUp) return
  if (!selectedChoice || (editionMode === 'manual' && !selectedFile)) {
    stagedPlaybackFile = file ? { file, filmId: selectedChoice?.imdbId } : undefined
    setPlaybackFileDetail(file?.name ?? '', Boolean(file))
    return
  }
  changePlaybackFile(selectedChoice.imdbId, selectionKey(), file)
  if (!movie) clearSubtitleHistory()
  void chooseMovie(selectedChoice, true, movie)
})
