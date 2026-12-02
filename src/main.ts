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
import { translateTrack, translationConfigured } from './translate/llm'
import { subtitleRows, wrapSubtitleRows } from './subtitles'
import {
  mountUi, setStatus, setSubtitle, setMode, registerCorrectAction, registerMoviePickHandler,
  enableCorrection, registerBilingualAction, registerPlaybackActions, setPlaybackControls,
  setBilingualButton, setCalibrationDetail, setMicLevel, registerDialogueLanguage, dialogueLanguageLabel, type Status,
  registerEditionActions, setSubtitleFiles, setEditionDetail, clearSubtitleHistory,
  registerPlaybackEnglishActions, setPlaybackEnglishDetail,
} from './ui'
import {
  BETA_ACCESS, HAS_STT,
  SUB_SOURCE,
  SUB_TARGET,
  TIMELINE_POLL_MS,
  DRIFT_WINDOW_MS,
} from './config'
import { parseTimecode, PlaybackClock } from './clock'
import { findActiveLine, formatClock } from './srt/timeline'
import { findCalibrationPosition } from './srt/match'
import { resolveChoice, listSubtitleFiles, isValidChineseTrack, NoSubtitleTracksError, type ResolvedMovie } from './movie/subtitles'
import { editionLabels, type FilmEdition, type SubtitleFileOption } from './movie/editions'
import { cacheKey, saveSubtitles, loadSubtitles } from './cache'
import { readPlaybackEnglish, loadPlaybackEnglish, savePlaybackEnglish, type PlaybackEnglishTrack } from './movie/playbackEnglish'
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
let stagedEnglishFile: { file: File; filmId?: string } | undefined
let activeCacheKey = ''
let attachedTranslationKey = ''
type EnglishAttachment = { track: PlaybackEnglishTrack | null; message?: string }
const englishEdits = new Map<string, Promise<EnglishAttachment>>()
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

function hasBilingualTracks() {
  const distinctLanguages = dialogueLanguage.toLowerCase().split(/[-_]/)[0] !== SUB_TARGET.toLowerCase().split(/[-_]/)[0]
  return Boolean(movie?.matchLines.length && movie.displayKind !== 'source' && distinctLanguages)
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
  const lines = movie.displayLines
  const elapsed = clock.elapsed()
  const displayText = findActiveLine(lines, elapsed)?.text ?? ''
  const hasOriginal = hasBilingualTracks()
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

function changeEnglishFile(filmId: string, edition: string, file: File | null) {
  const key = JSON.stringify([filmId, edition])
  const write = Promise.resolve(englishEdits.get(key)).then(async previous => {
    let track: PlaybackEnglishTrack | null
    try {
      track = file ? await readPlaybackEnglish(file) : null
    } catch (error) {
      return { track: previous ? previous.track : await loadPlaybackEnglish(bridge, filmId, edition),
        message: error instanceof Error ? error.message : '无法读取英文字幕文件' }
    }
    const saved = await savePlaybackEnglish(bridge, filmId, edition, track)
    return { track, message: saved ? undefined : '本次选择仅在当前会话生效' }
  })
  englishEdits.set(key, write)
  void write.then(result => {
    if (!result.message && englishEdits.get(key) === write) englishEdits.delete(key)
  })
}

async function chooseMovie(choice: MovieChoice, keepPosition = false, keepDisplay = false) {
  if (cleanedUp) return
  if (choice.imdbId !== selectedChoice?.imdbId) {
    if (stagedEnglishFile?.filmId && stagedEnglishFile.filmId !== choice.imdbId) stagedEnglishFile = undefined
    selectedFile = undefined
    subtitleFiles = []
  }
  const keepClock = keepPosition && selectedChoice?.imdbId === choice.imdbId && clock.isRunning
  const previousDisplay = keepClock && keepDisplay && movie && movie.displayKind !== 'source'
    ? { ...movie, matchLines: [], paired: false } : null
  const sourceLang = dialogueLanguage
  const edition = editionMode === 'manual' ? selectedFile : editionMode
  activeCacheKey = ''
  attachedTranslationKey = ''
  selectedChoice = choice
  setCalibrationDetail('')
  setEditionDetail('')
  setPlaybackEnglishDetail(stagedEnglishFile?.file.name ?? '', Boolean(stagedEnglishFile))
  const version = ++lookupVersion
  subtitleRequest?.abort()
  subtitleRequest = new AbortController()
  const { signal } = subtitleRequest
  cancelCorrection()
  clearPhoneNotice()
  cancelTranslation()
  if (!keepClock) {
    clock.stop()
    stopPolling()
    ended = false
    stopAfterLastCue = true
  }
  movie = previousDisplay
  void showCalibrationNotice(null)
  refreshPlaybackControls()
  lastTimelineText = null
  refreshBilingualButton()
  refreshCorrectionButton()
  if (previousDisplay) {
    setMode('timeline')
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
    if (stagedEnglishFile) {
      changeEnglishFile(choice.imdbId, editionKey, stagedEnglishFile.file)
      stagedEnglishFile = undefined
    }
    const edit = englishEdits.get(JSON.stringify([choice.imdbId, editionKey]))
    const { track, message }: EnglishAttachment = edit ? await edit :
      { track: await loadPlaybackEnglish(bridge, choice.imdbId, editionKey) }
    if (version !== lookupVersion) return
    setPlaybackEnglishDetail([track?.releaseName, message].filter(Boolean).join(' · '), Boolean(track))
    const baseKey = cacheKey(choice.imdbId, SUB_TARGET, sourceLang, editionKey)
    const key = baseKey + (track ? '/' + track.fingerprint : '')
    activeCacheKey = key
    attachedTranslationKey = track ? cacheKey(choice.imdbId, SUB_TARGET, undefined, editionKey) + '/english/' + track.fingerprint : ''
    const cached = await loadSubtitles(bridge, key, SUB_TARGET, sourceLang)
    if (version !== lookupVersion) return
    let active = cached
    if (!cached?.cutChecked || cached.displayKind === 'source' ||
        (cached.displayKind === 'downloaded' && (!cached.paired || !cached.matchLines.length))) {
      try {
        const existing = !cached && track ? await loadSubtitles(bridge, baseKey, SUB_TARGET, sourceLang) : null
        if (version !== lookupVersion) return
        const prior = cached ?? (existing?.displayKind === 'downloaded' ? existing : undefined)
        const resolved = await resolveChoice(choice, sourceLang, SUB_TARGET, prior, edition, signal, track ?? undefined)
        active = cached?.displayKind === 'downloaded' && resolved.displayKind === 'source' ? cached : resolved
      } catch (error) {
        active = cached ?? previousDisplay
        if (!active) throw error
      }
    }
    if (version !== lookupVersion || !active) return
    movie = active
    if (keepClock && clock.isPaused) void writeNotice()
    const cutLabel = active.edition && active.edition !== 'auto' ? editionLabels[active.edition] : '版本未标注'
    const lastCue = active.displayLines.at(-1)
    const release = active.releaseName || (typeof edition === 'object' ? edition.label : '')
    setEditionDetail([cutLabel, release, lastCue && '末条字幕 ' + formatClock(lastCue.end)].filter(Boolean).join(' · '))
    refreshBilingualButton()
    if (!keepClock) clock.start()
    refreshPlaybackControls()
    setMode(active.displayKind === 'source' ? 'sourcefile' : 'timeline')
    refreshCorrectionButton()
    if (!active.matchLines.length) setCalibrationDetail(`没有找到与当前版本匹配的${dialogueLanguageLabel()}字幕，无法用对白校正。可输入时间码跳转。`)
    if (!clock.isPaused) startPolling()
    lastTimelineText = null
    tickTimeline(true)
    if (active !== cached && active !== previousDisplay) {
      const saved = await saveSubtitles(bridge, key, active)
      if (version !== lookupVersion) return
      if (!saved) showPhoneNotice('track', 'error', '字幕未保存', true)
    }
    if (active.displayKind === 'source') void prepareTranslatedTrack(active, key, version)
  } catch (error) {
    if (version !== lookupVersion) return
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
}

async function prepareTranslatedTrack(active: ResolvedMovie, key: string, version: number) {
  if (translationRequest) return
  const request = new AbortController()
  translationRequest = request
  const sharedKey = attachedTranslationKey
  const current = () => !request.signal.aborted && version === lookupVersion && movie === active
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
      const hasClaude = await translationConfigured()
      if (!current()) return
      if (!hasClaude) {
        showPhoneNotice('track', 'listening', '翻译未配置', true)
        return
      }
      showPhoneNotice('track', 'connecting', '翻译中')
      displayLines = await translateTrack(active.title, active.displayLines, request.signal)
      if (!current()) return
    }
    if (/^zh/i.test(SUB_TARGET) && !isValidChineseTrack(displayLines)) throw new Error('译文语言与目标不符')
    const complete: ResolvedMovie = { ...active, displayLines, displayLanguage: SUB_TARGET, displayKind: 'translated' }
    movie = complete
    refreshBilingualButton()
    const saves = [saveSubtitles(bridge, key, complete)]
    if (sharedKey && !reuse) saves.push(saveSubtitles(bridge, sharedKey, { ...complete, matchLines: [], paired: false }))
    lastTimelineText = null
    setMode('timeline')
    if (!reuse) showPhoneNotice('track', clock.isPaused ? 'paused' : 'listening', '翻译完成', true)
    tickTimeline(true)
    if ((await Promise.all(saves)).includes(false) && movie === complete) showPhoneNotice('track', 'error', '字幕未保存', true)
  } catch {
    if (!request.signal.aborted && movie === active) showPhoneNotice('track', 'error', '翻译失败', true)
  } finally {
    if (translationRequest === request) translationRequest = null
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
  } else if (activeCacheKey && movie?.displayKind === 'source' && !translationRequest) {
    void prepareTranslatedTrack(movie, activeCacheKey, lookupVersion)
  } else if (selectedChoice && !movie?.matchLines.length) {
    void chooseMovie(selectedChoice, true, true)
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
  if (selectedChoice) void chooseMovie(selectedChoice, true, editionMode !== 'manual')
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
registerMoviePickHandler(chooseMovie)
registerPlaybackEnglishActions(file => {
  if (cleanedUp) return
  if (!selectedChoice || (editionMode === 'manual' && !selectedFile)) {
    stagedEnglishFile = file ? { file, filmId: selectedChoice?.imdbId } : undefined
    setPlaybackEnglishDetail(file?.name ?? '', Boolean(file))
    return
  }
  changeEnglishFile(selectedChoice.imdbId, selectionKey(), file)
  clearSubtitleHistory()
  void chooseMovie(selectedChoice, true)
})
