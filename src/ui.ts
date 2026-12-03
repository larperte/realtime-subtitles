import { movieLabel, searchMovies, type MovieChoice } from './movie/catalog'
import { editionLabels, type FilmEdition, type SubtitleFileOption } from './movie/editions'

// Companion UI shown on the phone / desktop browser. The glasses show only the
// current subtitle; this panel shows the live source line, the translated
// subtitle, and a rolling history so you can verify the pipeline end to end.

export type Status = 'connecting' | 'listening' | 'paused' | 'error'
export type UiMode = 'idle' | 'loading' | 'timeline' | 'sourcefile' | 'translating' | 'partial' | 'unavailable' | 'pickfile'

let statusEl: HTMLDivElement
let statusLabel: HTMLSpanElement
let statusTime: HTMLSpanElement
let micLevel: HTMLMeterElement
let modeEl: HTMLSpanElement
let sourceEl: HTMLDivElement
let subtitleEl: HTMLDivElement
let historyEl: HTMLDivElement
let correctBtn: HTMLButtonElement | null = null
let bilingualBtn: HTMLButtonElement
let pauseBtn: HTMLButtonElement
let seekBtn: HTMLButtonElement
let timecode: HTMLInputElement
let seekError: HTMLElement
let movieInput: HTMLInputElement
let movieResults: HTMLDivElement
let selectionEl: HTMLDivElement
let languageSelect: HTMLSelectElement
let editionSelect: HTMLSelectElement
let fileSelect: HTMLSelectElement
let moviePickHandler: ((movie: MovieChoice) => void) | undefined
let selectedMovie: MovieChoice | null = null

const HISTORY_MAX = 8

const MODE_LABEL: Record<UiMode, string> = {
  idle: '未指定影片',
  loading: '加载字幕中',
  timeline: '影片字幕',
  sourcefile: '原文字幕',
  translating: '翻译中',
  partial: '部分翻译',
  unavailable: '暂无字幕',
  pickfile: '待选字幕文件',
}

export function mountUi(initialLanguage: string) {
  const app = document.querySelector<HTMLDivElement>('#app')!
  app.innerHTML = `
    <main class="panel">
      <header>
        <h1>Realtime Subtitles</h1>
        <div class="header-right">
          <span id="mode" class="mode mode-idle">${MODE_LABEL.idle}</span>
          <div id="status" class="status" hidden><span role="status" aria-atomic="true"></span><span role="timer" aria-live="off"></span></div>
          <meter id="micLevel" min="0" max="100" value="0" aria-label="麦克风输入电平" title="麦克风输入电平" hidden></meter>
        </div>
      </header>
      <form id="seekForm" class="card" novalidate>
        <label class="label" for="timecode">跳转到时间码</label>
        <div class="seek-row">
          <input id="timecode" class="movie-input" type="text" placeholder="例如 42:10 或 1:02:33"
                 autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go"
                 aria-describedby="seekError" disabled />
          <button id="seekPlayback" class="transport-button" type="submit" disabled>跳转</button>
        </div>
        <div id="seekError" role="status" hidden></div>
      </form>
      <section class="card">
        <label class="label" for="movieSearch">搜索片名</label>
        <input id="movieSearch" class="movie-input" type="search"
               placeholder="例如：楚门的世界" autocomplete="off" />
        <div id="movieResults" class="movie-results" aria-live="polite"></div>
        <div id="selectedMovie" class="selected-movie" aria-live="polite" hidden></div>
        <div class="dialogue-row">
          <label for="dialogueLanguage">对白语言</label>
          <select id="dialogueLanguage" class="movie-input">
            <option value="en">英语</option>
            <option value="ja">日语</option>
            <option value="ko">韩语</option>
          </select>
        </div>
        <div class="dialogue-row">
          <label for="filmEdition">影片版本</label>
          <select id="filmEdition" class="movie-input"></select>
        </div>
        <div id="filePicker" hidden>
          <label class="label" for="subtitleFile">字幕文件</label>
          <select id="subtitleFile" class="movie-input" disabled></select>
        </div>
        <div id="editionDetail" role="status" hidden></div>
        <details class="playback-file">
          <summary>使用片源字幕</summary>
          <label for="playbackFile">选择本片当前版本的原声字幕文件（英语、日语或韩语，SRT 或 VTT）</label>
          <input id="playbackFile" type="file" accept=".srt,.vtt,text/vtt,application/x-subrip" />
          <div id="playbackFileDetail" role="status" hidden></div>
          <button id="clearPlaybackFile" class="transport-button" type="button" hidden>清除片源字幕</button>
        </details>
      </section>
      <section class="card">
        <div class="label">Source</div>
        <div id="source" class="source">—</div>
      </section>
      <section class="card subtitle-card">
        <div class="label">Subtitle</div>
        <div id="subtitle" class="subtitle">—</div>
      </section>
      <section class="card transport">
        <button id="pausePlayback" class="transport-button" type="button" disabled>暂停播放</button>
      </section>
      <div class="playback-actions">
        <button id="correct" class="correct-btn" disabled>校正字幕 · Correct drift</button>
        <button id="bilingual" class="bilingual-btn" aria-label="双语字幕" aria-pressed="false" disabled>双语字幕 · 不可用</button>
      </div>
      <div id="calibrationDetail" role="status" hidden></div>
      <section class="card">
        <div class="label">History</div>
        <div id="history" class="history"></div>
      </section>
      <footer>Tap the glasses temple to pause · double-tap to exit.</footer>
    </main>
  `
  statusEl = app.querySelector<HTMLDivElement>('#status')!
  statusLabel = statusEl.querySelector('[role="status"]')!
  statusTime = statusEl.querySelector('[role="timer"]')!
  micLevel = app.querySelector<HTMLMeterElement>('#micLevel')!
  modeEl = app.querySelector<HTMLSpanElement>('#mode')!
  sourceEl = app.querySelector<HTMLDivElement>('#source')!
  subtitleEl = app.querySelector<HTMLDivElement>('#subtitle')!
  historyEl = app.querySelector<HTMLDivElement>('#history')!
  correctBtn = app.querySelector<HTMLButtonElement>('#correct')
  bilingualBtn = app.querySelector<HTMLButtonElement>('#bilingual')!
  pauseBtn = app.querySelector<HTMLButtonElement>('#pausePlayback')!
  seekBtn = app.querySelector<HTMLButtonElement>('#seekPlayback')!
  timecode = app.querySelector<HTMLInputElement>('#timecode')!
  seekError = app.querySelector<HTMLElement>('#seekError')!
  movieInput = app.querySelector<HTMLInputElement>('#movieSearch')!
  movieResults = app.querySelector<HTMLDivElement>('#movieResults')!
  selectionEl = app.querySelector<HTMLDivElement>('#selectedMovie')!
  languageSelect = app.querySelector<HTMLSelectElement>('#dialogueLanguage')!
  if (!Array.from(languageSelect.options).some(option => option.value === initialLanguage)) {
    languageSelect.add(new Option(initialLanguage, initialLanguage))
  }
  languageSelect.value = initialLanguage
  editionSelect = app.querySelector<HTMLSelectElement>('#filmEdition')!
  for (const [value, label] of Object.entries(editionLabels)) editionSelect.add(new Option(label, value))
  editionSelect.add(new Option('手选字幕文件', 'manual'))
  editionSelect.value = 'auto'
  fileSelect = app.querySelector<HTMLSelectElement>('#subtitleFile')!
  wireMovieSearch()
  injectStyles()
  keepFocusedInputVisible(app)
}

function keepFocusedInputVisible(app: HTMLElement) {
  const viewport = window.visualViewport
  let pending = false
  let focusChanged = false
  let previousHeight = viewport?.height ?? window.innerHeight
  function schedule() {
    if (pending) return
    pending = true
    requestAnimationFrame(() => {
      pending = false
      const height = viewport?.height ?? window.innerHeight
      if (height <= 0) return
      const reveal = focusChanged || height < previousHeight
      previousHeight = height
      focusChanged = false
      const top = viewport?.offsetTop ?? 0
      const frame = app.getBoundingClientRect()
      // An overlay keyboard can cover part of the scroll area without resizing it.
      const inset = Math.max(0, frame.bottom - (top + height))
      app.style.setProperty('--input-inset', inset + 'px')
      if (!reveal) return
      const field = document.activeElement
      if (!(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) || !app.contains(field)) return
      const bounds = (field.closest('.seek-row') ?? field).getBoundingClientRect()
      const margin = Math.min(12, Math.max(0, (height - bounds.height) / 2))
      if (bounds.top < top + margin) app.scrollBy(0, bounds.top - top - margin)
      else if (bounds.bottom > top + height - margin) app.scrollBy(0, bounds.bottom - top - height + margin)
    })
  }
  app.addEventListener('focusin', () => {
    focusChanged = true
    schedule()
  })
  viewport?.addEventListener('resize', schedule)
  window.addEventListener('resize', schedule)
}

function wireMovieSearch() {
  let request: AbortController | undefined
  let debounce: number | undefined
  function cancelSearch() {
    clearTimeout(debounce)
    request?.abort()
    movieResults.replaceChildren()
  }
  function choose(movie: MovieChoice) {
    cancelSearch()
    selectedMovie = movie
    movieInput.value = movieLabel(movie)
    selectionEl.textContent = '当前影片 · ' + movieLabel(movie)
    selectionEl.hidden = false
    moviePickHandler?.(movie)
  }
  movieInput.addEventListener('input', () => {
    cancelSearch()
    const query = movieInput.value.trim()
    if (query.length < 2) return
    const controller = new AbortController()
    request = controller
    debounce = window.setTimeout(async () => {
      movieResults.textContent = '搜索中…'
      try {
        const hits = await searchMovies(query, controller.signal)
        if (controller.signal.aborted) return
        movieResults.textContent = hits.length ? '' : '没有找到匹配的电影'
        for (const hit of hits) {
          const button = document.createElement('button')
          button.type = 'button'
          button.className = 'movie-result'
          button.textContent = movieLabel(hit)
          button.addEventListener('click', () => choose(hit))
          movieResults.appendChild(button)
        }
      } catch {
        if (!controller.signal.aborted) movieResults.textContent = '搜索暂时不可用，请稍后重试'
      }
    }, 300)
  })
}

export function registerMoviePickHandler(fn: (movie: MovieChoice) => void) {
  moviePickHandler = fn
  if (selectedMovie) fn(selectedMovie)
}

export function registerDialogueLanguage(fn: (language: string) => void) {
  languageSelect.addEventListener('change', () => fn(languageSelect.value))
  fn(languageSelect.value)
}

export function dialogueLanguageLabel(): string {
  return languageSelect.selectedOptions[0].text
}

export function registerEditionActions(onEdition: (edition: FilmEdition | 'manual') => void, onFile: (id: string) => void) {
  function changeEdition() {
    const value = editionSelect.value as FilmEdition | 'manual'
    document.getElementById('filePicker')!.hidden = value !== 'manual'
    onEdition(value)
  }
  editionSelect.addEventListener('change', changeEdition)
  fileSelect.addEventListener('change', () => onFile(fileSelect.value))
  changeEdition()
}

export function setSubtitleFiles(files: SubtitleFileOption[], prompt: string) {
  const placeholder = new Option(prompt, '')
  placeholder.disabled = true
  const groups = new Map<string, HTMLOptGroupElement>()
  for (const file of files) {
    let group = groups.get(file.language)
    if (!group) {
      group = document.createElement('optgroup')
      group.label = file.language === 'zh' ? '中文' :
        Array.from(languageSelect.options).find(option => option.value === file.language)?.text ?? file.language
      groups.set(file.language, group)
    }
    group.append(new Option(file.label, file.id))
  }
  fileSelect.replaceChildren(placeholder, ...groups.values())
  fileSelect.value = ''
  fileSelect.disabled = files.length === 0
}

export function setEditionDetail(text: string) {
  const detail = document.getElementById('editionDetail')!
  detail.textContent = text
  detail.hidden = !text
}

export function registerPlaybackFileActions(onFile: (file: File | null) => void) {
  const input = document.querySelector<HTMLInputElement>('#playbackFile')!
  input.addEventListener('change', () => {
    const file = input.files?.[0]
    input.value = ''
    if (file) onFile(file)
  })
  document.getElementById('clearPlaybackFile')!.addEventListener('click', () => onFile(null))
}

export function setPlaybackFileDetail(text: string, canClear: boolean) {
  const detail = document.getElementById('playbackFileDetail')!
  detail.textContent = text
  detail.hidden = !text
  document.getElementById('clearPlaybackFile')!.hidden = !canClear
}

export function clearSubtitleHistory() {
  historyEl.replaceChildren()
}

// Wire the "Correct drift" button to the app's drift-correction routine
// (registered by main.ts). No-op until registered.
export function registerCorrectAction(fn: () => Promise<void>) {
  correctBtn?.addEventListener('click', () => { void fn() })
}

export function enableCorrection(enabled: boolean) {
  if (correctBtn) correctBtn.disabled = !enabled
}

export function registerPlaybackActions(toggle: () => void, seek: (text: string) => boolean) {
  pauseBtn.addEventListener('click', toggle)
  timecode.addEventListener('input', clearSeekError)
  timecode.form!.addEventListener('submit', event => {
    event.preventDefault()
    if (seekBtn.disabled) return
    if (seek(timecode.value)) {
      clearSeekError()
      timecode.blur()
    } else {
      timecode.setAttribute('aria-invalid', 'true')
      seekError.textContent = '请输入有效时间码，例如 42:10 或 1:02:33。'
      seekError.hidden = false
    }
  })
}

function clearSeekError() {
  timecode.removeAttribute('aria-invalid')
  seekError.textContent = ''
  seekError.hidden = true
}

export function setPlaybackControls(available: boolean, label: string) {
  pauseBtn.disabled = seekBtn.disabled = timecode.disabled = !available
  pauseBtn.textContent = label
  if (!available) {
    timecode.value = ''
    clearSeekError()
  }
}

export function setCalibrationDetail(text: string) {
  const detail = document.getElementById('calibrationDetail')!
  detail.textContent = text
  detail.hidden = !text
}

export function registerBilingualAction(fn: () => void) {
  bilingualBtn.addEventListener('click', fn)
}

export function setBilingualButton(available: boolean, active: boolean) {
  bilingualBtn.disabled = !available
  bilingualBtn.setAttribute('aria-pressed', String(active))
  bilingualBtn.textContent = '双语字幕 · ' + (available ? (active ? '开' : '关') : '不可用')
}

export function setStatus(kind: Status, text: string, timestamp = '') {
  if (!statusEl) return
  const className = `status status-${kind}`
  if (statusEl.className !== className) statusEl.className = className
  if (statusLabel.textContent !== text) statusLabel.textContent = text
  const time = timestamp ? ' ' + timestamp : ''
  if (statusTime.textContent !== time) statusTime.textContent = time
  statusEl.hidden = !text
}

export function setMicLevel(rms: number | null) {
  micLevel.hidden = rms === null
  if (rms === null) return
  const db = 20 * Math.log10(Math.max(rms, 1) / 32768)
  micLevel.value = Math.min(100, Math.max(0, (db + 66) * 100 / 60))
}

export function setMode(m: UiMode) {
  if (!modeEl) return
  modeEl.className = `mode mode-${m}`
  modeEl.textContent = MODE_LABEL[m]
}

export function setSubtitle(source: string, translated: string) {
  if (!sourceEl || !subtitleEl) return
  sourceEl.textContent = source || '—'
  subtitleEl.textContent = translated || '—'
  if (translated) pushHistory(source, translated)
}

function pushHistory(source: string, translated: string) {
  if (!historyEl) return
  const row = document.createElement('div')
  row.className = 'history-row'
  const s = document.createElement('div')
  s.className = 'history-source'
  s.textContent = source
  const t = document.createElement('div')
  t.className = 'history-sub'
  t.textContent = translated
  row.append(s, t)
  historyEl.prepend(row)
  while (historyEl.children.length > HISTORY_MAX) {
    historyEl.lastChild?.remove()
  }
}

function injectStyles() {
  const css = `
    :root { color-scheme: dark; }
    html, body { margin: 0; background: #232323; color: #E5E5E5;
      font: 16px/1.4 -apple-system, BlinkMacSystemFont, 'Helvetica Neue', system-ui, sans-serif;
      -webkit-text-size-adjust: 100%; }
    .panel { display: flex; flex-direction: column; gap: 14px;
      width: 100%; max-width: 640px; margin: 0 auto; padding: 24px;
      padding-bottom: calc(24px + var(--input-inset, 0px)); box-sizing: border-box; }
    header { display: flex; align-items: baseline; justify-content: space-between;
      flex-wrap: wrap; gap: 4px 16px; }
    h1 { font-size: 18px; font-weight: 600; margin: 0; letter-spacing: 0.02em; }
    .header-right { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 12px;
      min-width: 0; font-size: 14px; line-height: 1.5; }
    .mode { color: #BDBDBD; }
    .status { color: #E5E5E5; overflow-wrap: anywhere; }
    .status [role="timer"] { font-variant-numeric: tabular-nums; white-space: pre; }
    #micLevel { width: 48px; height: 10px; align-self: center; }
    @media (max-width: 480px) {
      header { flex-direction: column; align-items: stretch; }
    }
    .movie-input { width: 100%; box-sizing: border-box; font: inherit; font-size: 16px;
      color: #E5E5E5; background: #232323; border: 1px solid #3E3E3E; border-radius: 8px;
      padding: 10px 12px; outline: none; }
    .movie-input:focus { border-color: #3CFA44; }
    .movie-results { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
    .movie-result { text-align: left; font: inherit; border: 1px solid #505050; min-height: 42px; font-size: 14px; color: #C8C8C8; padding: 8px 10px; border-radius: 6px;
      background: #2E2E2E; cursor: pointer; }
    .selected-movie { margin-top: 6px; color: #d0d0d0; font-size: 14px; }
    .dialogue-row { display: flex; align-items: center; justify-content: space-between; gap: 12px;
      margin-top: 12px; font-size: 14px; }
    .dialogue-row select { width: auto; min-width: 7em; min-height: 44px; }
    #filePicker, #editionDetail { margin-top: 10px; }
    #subtitleFile { min-height: 44px; }
    #editionDetail { font-size: 14px; color: #c8c8c8; overflow-wrap: anywhere; }
    .playback-file { margin-top: 12px; font-size: 14px; }
    .playback-file summary { cursor: pointer; padding: 6px 0; }
    .playback-file label { display: block; margin: 6px 0; }
    .playback-file input { width: 100%; }
    #playbackFileDetail { margin: 6px 0; color: #c8c8c8; overflow-wrap: anywhere; }
    .movie-result:hover { background: #3E3E3E; color: #fff; }
    .card { background: #2E2E2E; border: 1px solid #3E3E3E; border-radius: 12px; padding: 14px 16px; }
    .beta-access { font-size: 14px; }
    .beta-access summary { cursor: pointer; }
    .beta-access form { margin-top: 12px; }
    .beta-actions { display: flex; gap: 8px; margin-top: 10px; }
    .beta-actions button { font: inherit; padding: 6px 12px; cursor: pointer; }
    .beta-result:not(:empty) { display: block; margin-top: 8px; }
    .label { display: block; font-size: 11px; letter-spacing: 0.08em; text-transform: uppercase;
      color: #7B7B7B; margin-bottom: 6px; }
    .source { font-size: 15px; color: #B0B0B0; white-space: pre-wrap; word-break: break-word; }
    .subtitle-card { border-color: #3CFA44; background: rgba(60,250,68,0.05); }
    .subtitle { font-size: 20px; font-weight: 600; color: #E5E5E5; text-align: center;
      white-space: pre-wrap; word-break: break-word; min-height: 1.5em; }
    .transport { display: grid; gap: 14px; }
    .transport-button { min-height: 44px; padding: 8px 16px; font: inherit; font-size: 15px;
      background: #292929; color: #e5e5e5; border: 1px solid #777; border-radius: 8px; cursor: pointer; }
    .transport :disabled, #seekForm :disabled { opacity: 0.5; cursor: default; }
    .seek-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
    #timecode { font-variant-numeric: tabular-nums; }
    #seekError { margin-top: 6px; font-size: 14px; color: #f2c0a2; }
    .history { display: flex; flex-direction: column; gap: 8px; }
    .history-row { border-top: 1px solid #3E3E3E; padding-top: 8px; }
    .history-row:first-child { border-top: none; padding-top: 0; }
    .history-source { font-size: 13px; color: #8A8A8A; }
    .history-sub { font-size: 15px; color: #D0D0D0; margin-top: 2px; white-space: pre-line; }
    .history:empty::after { content: '暂无字幕记录'; color: #6a6a6a; font-size: 13px; }
    .playback-actions { display: flex; gap: 10px; }
    #calibrationDetail { font-size: 14px; color: #d0d0d0; }
    .playback-actions button { flex: 1; min-height: 44px; }
    .correct-btn, .bilingual-btn { font: inherit; font-size: 14px; font-weight: 600; color: #232323;
      background: #3CFA44; border: 1px solid #3CFA44; border-radius: 10px;
      padding: 12px; cursor: pointer; }
    .bilingual-btn { color: #E5E5E5; background: #2E2E2E; border-color: #777; }
    .bilingual-btn[aria-pressed="true"] { color: #3CFA44; border-color: #3CFA44; }
    .playback-actions button:disabled { opacity: 0.5; cursor: default; }
    .correct-btn:hover:not(:disabled) { background: #52ff5c; }
    footer { font-size: 12px; color: #7B7B7B; text-align: center; }
  `
  const style = document.createElement('style')
  style.textContent = css
  document.head.appendChild(style)
}
