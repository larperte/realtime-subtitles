// A local timed track covers silence. The second calibration sends delayed
// synthetic dialogue to real transcription and matches the selected movie's track.
import { CreateStartUpPageContainer, EvenAppBridge, TextContainerProperty, waitForEvenAppBridge } from '@evenrealities/even_hub_sdk'
import { serializeSrt } from '../src/srt/parse'
import { wrapSubtitleRows } from '../src/subtitles'
import { cacheKey, loadSubtitles } from '../src/cache'
import { SUB_TARGET, SUB_SOURCE } from '../src/config'
import { translationConfigured } from '../src/translate/llm'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const mode = () => document.querySelector('#mode').textContent
const status = () => document.querySelector('#status')?.textContent ?? ''
function playbackSeconds(text = status()) {
  const match = /^播放中\s+(\d+(?::\d{2}){1,2})$/.exec(text)
  return match ? match[1].split(':').reduce((total, part) => total * 60 + Number(part), 0) : null
}
async function report(event, details) {
  const response = await fetch('/__test/event', { method: 'POST', body: JSON.stringify({ event, details }) })
  if (!response.ok) throw new Error('Test recorder HTTP ' + response.status)
}
async function until(read, description, timeout = 30000) {
  const end = Date.now() + timeout
  while (true) {
    const value = await read()
    if (value) return value
    if (Date.now() >= end) throw new Error(description + ' timed out. ' + status())
    await sleep(100)
  }
}

let mic = false, calibrating = false
let micOpens = 0, unexpectedMicOpens = 0, uploads = 0, quoteLookups = 0
const bytesPerMs = 32 // mono PCM16 at 16 kHz
const dialogueDelayMs = 4000
let dialogue, delayedDialogue, feedDialogue = false, nativeFrames = 0
let firstDialogueAt, uploadedAudio
const microphoneReplies = []
const glassesFrames = []
const notices = []
const phoneStates = []
const screen = { subtitle: '', calibration: '' }
const proofs = new Map()
const gestures = []
const clockId = 'tt999998887'
const clockTitle = 'Subtitle Clock Check'
const captureFixtureOnly = new URLSearchParams(location.search).has('capture-fixture')
const fixtureId = 'tt999998888'
const fixtureTitle = 'Midnight Projection Check'
const missingId = 'tt999998889'
const missingTitle = 'Silent Unavailable Fixture'
const original = ['The velvet curtain is stuck.', 'Check the brass pulley.', 'It turns, but the rope is twisted.',
  'Pass me the wooden ladder.', 'The curtain is moving again.', 'Let the projection begin.']
const fixtureSrt = original.map((line, i) => (i + 1) + '\n00:0' + i + ':00,000 --> 00:0' + i + ':58,500\n' + line).join('\n\n')
const platformFetch = window.fetch.bind(window)
let jobs = 0, fixtureResult, pairedCue

// Only the known speech waveform may leave the simulator. The app may apply
// one gain to that waveform; verify every PCM sample, including its padding.
function verifyFixtureAudio(pcm) {
  const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const fixture = new DataView(dialogue.buffer, dialogue.byteOffset, dialogue.byteLength)
  function firstSound(view) {
    for (let i = 0; i < view.byteLength; i += 2) if (view.getInt16(i, true) !== 0) return i
    throw new Error('Missing dialogue waveform')
  }
  const offset = firstSound(samples) - firstSound(fixture)
  if (offset < 0 || offset > 600 * bytesPerMs || pcm.length < offset + dialogue.length) throw new Error('Incomplete fixture waveform')
  let peak = 0
  for (let i = 2; i < fixture.byteLength; i += 2) {
    if (Math.abs(fixture.getInt16(i, true)) > Math.abs(fixture.getInt16(peak, true))) peak = i
  }
  const gain = samples.getInt16(peak + offset, true) / fixture.getInt16(peak, true)
  if (gain < 1) throw new Error('Unexpected fixture gain')
  for (let i = 0; i < samples.byteLength; i += 2) {
    const idx = i - offset
    const padding = idx < 0 || idx >= fixture.byteLength
    const expected = padding ? 0 : fixture.getInt16(idx, true) * gain
    if (Math.abs(samples.getInt16(i, true) - expected) > (padding ? 0 : 1)) throw new Error('Unexpected audio in simulator speech request')
  }
  return { leadingSilenceMs: offset / bytesPerMs, wavAudioMs: pcm.length / bytesPerMs, gain }
}

window.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url || input, location.href)
  if (url.hostname.includes('quodb') || url.pathname.startsWith('/quodb/')) {
    quoteLookups++
    return Promise.reject(new Error('Unexpected voice identification request'))
  }
  if (url.pathname === '/api/speech' && init?.method === 'POST') {
    const pcm = init.body instanceof Uint8Array ? init.body.subarray(44) : null
    if (!feedDialogue || !pcm?.length) throw new Error('Unexpected simulator speech request')
    uploadedAudio = verifyFixtureAudio(pcm)
    uploads++
  }
  if (url.hostname === 'v3-cinemeta.strem.io' && decodeURIComponent(url.pathname).includes('search=' + clockTitle)) {
    return Promise.resolve(Response.json({ metas: [{ id: clockId, name: clockTitle, releaseInfo: '2026' }] }))
  }
  if (url.hostname === 'opensubtitles-v3.strem.io' && url.pathname.includes(clockId)) {
    return Promise.resolve(Response.json({ subtitles: ['eng', 'zhs'].map(lang => ({ lang, url: 'https://subs5.strem.io/__clock_' + lang })) }))
  }
  if (url.pathname.startsWith('/__clock_')) {
    const lines = url.pathname.endsWith('zhs') ?
      ['第一句对白', '第二句对白', '你为什么想和我生孩子？'] :
      ['First line.', 'Second line.', 'Why do you want to have a baby with me?']
    const times = ['00:00:00,000 --> 00:00:04,000', '00:00:04,000 --> 00:01:00,000', '00:53:34,370 --> 00:53:55,000']
    return Promise.resolve(new Response(lines.map((line, i) => [i + 1, times[i], line].join('\n')).join('\n\n')))
  }
  if (url.hostname === 'v3-cinemeta.strem.io' && decodeURIComponent(url.pathname).includes('search=' + missingTitle)) {
    return Promise.resolve(Response.json({ metas: [{ id: missingId, name: missingTitle, releaseInfo: '2026' }] }))
  }
  if (url.hostname === 'opensubtitles-v3.strem.io' && url.pathname.includes(missingId)) {
    return Promise.resolve(Response.json({ subtitles: [] }))
  }
  if (url.pathname === '/api/translate-track' && init?.method === 'POST') jobs++
  if (url.hostname === 'v3-cinemeta.strem.io' && decodeURIComponent(url.pathname).includes('search=' + fixtureTitle)) {
    return Promise.resolve(Response.json({ metas: [{ id: fixtureId, name: fixtureTitle, releaseInfo: '2026' }] }))
  }
  if (url.hostname === 'opensubtitles-v3.strem.io' && url.pathname.includes(fixtureId)) {
    return Promise.resolve(Response.json({ subtitles: [{ lang: 'eng', url: 'https://subs5.strem.io/__even_fixture.srt' }] }))
  }
  if (url.pathname === '/__even_fixture.srt') return Promise.resolve(new Response(fixtureSrt))
  if (url.pathname.startsWith('/opensubtitles/') && [fixtureId.slice(2), missingId.slice(2)].includes(url.searchParams.get('imdb_id'))) {
    return Promise.resolve(Response.json({ data: [] }))
  }
  return platformFetch(input, init)
}
const proto = EvenAppBridge.prototype
const audioControl = proto.audioControl
proto.audioControl = async function (on) {
  const requestedAt = performance.now()
  if (on) {
    micOpens++
    if (!calibrating) unexpectedMicOpens++
  }
  const result = await audioControl.call(this, on)
  microphoneReplies.push({ open: on, result, requestedAt })
  mic = on && result
  return result
}
const subscribe = proto.onEvenHubEvent
proto.onEvenHubEvent = function (callback) {
  let attempt = -1, offset = 0
  return subscribe.call(this, event => {
    if (!event.audioEvent) return callback(event)
    // Keep real frame boundaries and timing, replacing every sample before the application sees it.
    if (attempt !== micOpens) { attempt = micOpens; offset = 0 }
    const pcm = new Uint8Array(event.audioEvent.audioPcm.length)
    if (feedDialogue) {
      pcm.set(delayedDialogue.subarray(offset, offset + pcm.length))
      if (firstDialogueAt === undefined && pcm.some(byte => byte !== 0)) firstDialogueAt = performance.now()
    }
    offset += pcm.length
    callback({ ...event, audioEvent: { ...event.audioEvent, audioPcm: pcm } })
  })
}
const startup = proto.createStartUpPageContainer
proto.createStartUpPageContainer = async function (page) {
  const [sub, info] = ['subtitle', 'calibration'].map(name => page.textObject.find(item => item.containerName === name))
  if (sub?.containerID !== 1 || info?.containerID !== 2 || info.content.trim() ||
      !(sub.yPosition + sub.height <= info.yPosition || info.yPosition + info.height <= sub.yPosition)) {
    throw new Error('Subtitles and calibration need two separate, non-overlapping native text containers')
  }
  screen.subtitle = sub.content
  screen.calibration = info.content
  return startup.call(this, page)
}
const render = proto.textContainerUpgrade
proto.textContainerUpgrade = async function (update) {
  const result = await render.call(this, update)
  if (!result) return result
  const name = update.containerName
  if ((name === 'subtitle' ? 1 : name === 'calibration' ? 2 : null) !== update.containerID) {
    throw new Error('Native display update used an unexpected container')
  }
  screen[name] = update.content
  const frame = { ...screen, text: update.content, at: performance.now(), clock: document.querySelector('#source')?.textContent }
  if (name === 'calibration') notices.push(frame)
  else glassesFrames.push(frame)
  const stage = screen.calibration
  if (calibrating && screen.subtitle.trim() &&
      (stage === '采样中' || stage === '校正完成') && !proofs.has(stage)) {
    proofs.set(stage, report('alongside', { stage, subtitle: screen.subtitle }))
  }
  return result
}
const storeTracks = proto.setLocalStorage
proto.setLocalStorage = async function (key, value) {
  const saved = await storeTracks.call(this, key, value)
  if (key.startsWith('subtitles/')) {
    const stored = await this.getLocalStorage(key)
    if (!saved || stored !== value) {
      await report('failed', { message: 'The automatic device cache write could not be read back' })
      return saved
    }
    const movie = JSON.parse(stored)
    if (movie.title.startsWith(fixtureTitle)) fixtureResult = movie
    await report('tracks', { title: movie.title, displayCues: movie.displayLines.length, sourceCues: movie.matchLines.length, saved })
  }
  return saved
}

async function calibrate(withDialogue) {
  const before = nativeFrames, commandStart = microphoneReplies.length
  const firstFrame = glassesFrames.length
  const firstNotice = notices.length
  const firstPhoneState = phoneStates.length
  calibrating = true
  feedDialogue = withDialogue
  const button = document.querySelector('#correct')
  const pressed = performance.now()
  button.click()
  await until(() => mic, 'Opening the real simulator microphone')
  await until(() => !button.disabled && !mic, 'Completing the correction')
  const expectedFeedback = withDialogue ? '校正完成' : '请放大音量再试'
  const feedback = phoneStates.slice(firstPhoneState).find(state => state.text === expectedFeedback)
  if (!feedback) throw new Error('Unexpected phone calibration result: ' + status())
  const framesAtStop = nativeFrames
  await sleep(600)
  const replies = microphoneReplies.slice(commandStart)
  if (framesAtStop <= before || nativeFrames !== framesAtStop || !replies.some(c => !c.open)) {
    throw new Error('The simulator must send frames during calibration and stop after it closes')
  }
  const results = { status: feedback.text, recordedFrames: framesAtStop - before, framesAfterStop: nativeFrames - framesAtStop, replies }
  // The phone button is re-enabled before the queued native text write is acknowledged.
  await until(() => notices[firstNotice + 2], 'Receiving the terminal calibration notice on the glasses', 5000)
  const stages = notices.slice(firstNotice, firstNotice + 3).map(frame => frame.text)
  const expected = ['采样中', '采样完成校正字幕中', expectedFeedback]
  if (stages.length !== expected.length || !stages.every((stage, i) => stage === expected[i])) {
    throw new Error('Unexpected calibration stages on the glasses: ' + JSON.stringify(stages))
  }
  results.stages = stages
  const [sampling, processing, completion] = notices.slice(firstNotice)
  results.samplingLatencyMs = Math.round(sampling.at - pressed)
  results.samplingVisibleMs = Math.round(processing.at - sampling.at)
  const minVisibleMs = withDialogue ? dialogueDelayMs + 2800 : 11700
  const open = replies.find(reply => reply.open)
  if (!open || sampling.at > open.requestedAt || results.samplingVisibleMs < minVisibleMs) {
    throw new Error('The native microphone started before the status was visible or sampling ended early: ' + JSON.stringify(results))
  }
  const next = await until(() => notices[firstNotice + 3], 'Clearing only the status line')
  if (next.text.trim()) throw new Error('The calibration line retained text after completion')
  const movieFrames = glassesFrames.slice(firstFrame)
  if (movieFrames.some(frame => expected.includes(frame.text))) throw new Error('A status replaced a movie subtitle')
  if (withDialogue) {
    const completionMs = Math.round(next.at - completion.at)
    if (completionMs < 900 || completionMs > 1500) throw new Error('校正完成 stayed on the glasses for ' + completionMs + ' ms')
    if (document.querySelector('#pausePlayback').textContent === '恢复播放') {
      throw new Error('Playback was paused during calibration; observed native gestures: ' + JSON.stringify(gestures))
    }
    const corrected = movieFrames.filter(frame => frame.at >= processing.at && frame.at <= completion.at)
    if (!corrected.length) throw new Error('The matched movie did not update until after its status disappeared')
    const clock = /^\[([\d:]+)\]/.exec(completion.clock)
    const seconds = clock?.[1].split(':').reduce((total, part) => total * 60 + Number(part), 0)
    if (!uploadedAudio || firstDialogueAt === undefined) throw new Error('The late dialogue did not reach transcription')
    const expectedTime = pairedCue.sourceMs + (completion.at - firstDialogueAt)
    if (seconds === undefined || Math.abs(seconds * 1000 - expectedTime) > 1800) {
      throw new Error('The correction did not use the actual start of the late dialogue: ' + JSON.stringify({ seconds, expectedTime }))
    }
    Object.assign(results, { completionMs, clock: clock[1], expectedTimeMs: Math.round(expectedTime),
      fixtureLeadingMs: dialogueDelayMs, ...uploadedAudio, atCompletion: completion.subtitle, atClear: next.subtitle })
  } else {
    const duringSampling = movieFrames.filter(frame => frame.at >= sampling.at && frame.at < processing.at)
    if (!sampling.subtitle.trim() || !duringSampling.some(frame => frame.text !== sampling.subtitle)) {
      throw new Error('An opening subtitle should change in its own container while 采样中 is still on screen')
    }
    Object.assign(results, { beforeSample: sampling.subtitle, duringSampling: duringSampling.map(frame => frame.text) })
  }
  await Promise.all(proofs.values())
  const restored = await until(() => phoneStates.find(state => state.at > feedback.at && playbackSeconds(state.text) !== null),
    'Restoring the live playback clock after ' + feedback.text, 5500)
  results.restored = restored.text
  results.feedbackMs = Math.round(restored.at - feedback.at)
  if (results.feedbackMs < 1650 || results.feedbackMs > 2550) throw new Error('Unexpected phone feedback duration: ' + results.feedbackMs)
  const advancing = await until(() => phoneStates.find(state => state.at > restored.at && playbackSeconds(state.text) > playbackSeconds(restored.text)),
    'Advancing the restored playback clock from ' + restored.text, 5000)
  results.playbackAfter = advancing.text
  calibrating = false
  feedDialogue = false
  return results
}

const hasChinese = text => /\p{Script=Han}/u.test(text)
function isBilingualCue(text) {
  const [target, source, extra] = text.split('\n')
  return hasChinese(target) && Boolean(source) && /[A-Za-z]{2}/.test(source) && !hasChinese(source) && extra === undefined
}

let stopMonitoring, statusObserver
try {
  dialogue = new Uint8Array(await (await fetch('/__test/audio/dialogue')).arrayBuffer())
  delayedDialogue = new Uint8Array(dialogueDelayMs * bytesPerMs + dialogue.length)
  delayedDialogue.set(dialogue, dialogueDelayMs * bytesPerMs)
  const bridge = await waitForEvenAppBridge()
  // A WebView reload keeps the simulator's native page. Exercise an upgrade
  // from the previous one-container layout before starting the real app.
  if (!sessionStorage.getItem('legacy-native-page')) {
    const oldSubtitle = new TextContainerProperty({
      containerID: 1, containerName: 'subtitle', xPosition: 0, yPosition: 196,
      width: 576, height: 84, paddingLength: 8, content: '旧版字幕', isEventCapture: 1,
    })
    const result = await startup.call(bridge, new CreateStartUpPageContainer({ containerTotalNum: 1, textObject: [oldSubtitle] }))
    if (result !== 0) throw new Error('Unable to create the legacy native page: ' + result)
    sessionStorage.setItem('legacy-native-page', 'created')
    await report('legacy-page', { result })
    location.reload()
    await sleep(5000)
    throw new Error('The simulator did not reload the old WebView')
  }
  stopMonitoring = subscribe.call(bridge, event => {
    if (event.audioEvent?.audioPcm.length) nativeFrames++
    const touch = event.textEvent ?? event.sysEvent
    if (touch) gestures.push({ envelope: event.textEvent ? 'text' : 'system', type: touch.eventType ?? 0, status: status() })
  })
  await import('/src/main.ts')
  statusObserver = new MutationObserver(() => {
    const text = status()
    if (phoneStates.at(-1)?.text !== text) phoneStates.push({ text, at: performance.now() })
  })
  statusObserver.observe(document.querySelector('#status'), { subtree: true, childList: true, characterData: true })
  await until(() => mode() === '未指定影片', 'Waiting for a manual selection')
  const input = document.querySelector('#movieSearch')
  if (micOpens || uploads || quoteLookups || document.querySelector('#clearPick')) throw new Error('Unexpected recognition at startup')
  await report('idle', { micOpens, uploads, quoteLookups })
  async function select(query, label) {
    input.value = query
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const choice = await until(() => [...document.querySelectorAll('.movie-result')].find(b => b.textContent === label), 'Manual search for ' + label)
    if (query === '楚门的世界') await report('search', { input: input.value, candidate: choice.textContent })
    choice.click()
  }

  // Use a known cue boundary for the silent pass. A public release can have
  // a long opening credit; its timing should not determine this test's duration.
  await select(clockTitle, clockTitle + ' (2026)')
  await until(() => playbackSeconds() >= 2 && screen.subtitle === wrapSubtitleRows(['第一句对白']), 'Playing the silent fixture at its first cue')
  const silence = await calibrate(false)
  if (input.value !== clockTitle + ' (2026)' || uploads || micOpens !== 1) throw new Error('Silent correction changed the movie or uploaded audio')
  await report('silent', { title: input.value, ...silence, uploads })

  const title = captureFixtureOnly ? clockTitle + ' (2026)' : 'The Truman Show (1998)'
  if (!captureFixtureOnly) await select('楚门的世界', title)
  await until(() => mode() === '影片字幕' && playbackSeconds() !== null, 'Loading and playing the selected subtitles')
  if (input.value !== title || micOpens !== 1 || uploads || quoteLookups) throw new Error('Selection must remain pinned with the mic off')
  await report('selected', { title: input.value, status: status(), micOpens, uploads })
  const initialSeconds = playbackSeconds()
  await until(() => playbackSeconds() > initialSeconds, 'Advancing the playback clock from the start', 2500)
  // Cache hits never call setLocalStorage. Inspect the exact file being played
  // whether it was fetched for this run or restored by the app at selection.
  const id = captureFixtureOnly ? clockId : 'tt0120382'
  const movie = await until(() => loadSubtitles(bridge, cacheKey(id, SUB_TARGET, SUB_SOURCE), SUB_TARGET), 'Reading the selected subtitle tracks')
  const line = movie.matchLines.find(l => /have a baby with me/i.test(l.text.replace(/\s+/g, ' ')))
  const chinese = line && movie.displayLines.filter(l => l.start <= line.end + 900 && l.end >= line.start - 900)
  pairedCue = line && { sourceMs: line.start, chinese: chinese.map(l => l.text).join(' ') }
  if (!pairedCue || Math.abs(pairedCue.sourceMs - 3214370) > 4000 || !/孩|寶寶|宝宝|生育/.test(pairedCue.chinese)) {
    throw new Error('English and Chinese did not align at the test dialogue: ' + JSON.stringify(pairedCue))
  }
  await report('paired', pairedCue)
  if (screen.calibration.trim() === 'Ⅱ暂停中') {
    await report('resume', { gestures })
    await until(() => playbackSeconds() !== null, 'Resuming playback on the isolated simulator')
  }
  const bilingual = document.querySelector('#bilingual')
  if (!bilingual || bilingual.disabled || bilingual.getAttribute('aria-pressed') !== 'false') {
    throw new Error('The bilingual switch must be available for the paired Chinese and English tracks')
  }
  bilingual.click()
  if (bilingual.getAttribute('aria-pressed') !== 'true') throw new Error('The bilingual switch did not turn on')
  const spoken = await calibrate(true)
  if (mic || input.value !== title || micOpens !== 2 || uploads !== 1 || quoteLookups || jobs) throw new Error('Correction changed the selection or started another request')
  await report('corrected', { title: input.value, ...spoken, mic, micOpens, uploads, quoteLookups })
  const completed = notices.findLast(notice => notice.text === '校正完成')
  const pair = isBilingualCue(completed.subtitle) ? { text: completed.subtitle } :
    await until(() => glassesFrames.find(frame => frame.at >= completed.at && isBilingualCue(frame.text)), 'Chinese and English subtitle on the glasses')
  const clock = /^\[([\d:]+)\]/.exec(document.querySelector('#source').textContent)
  const seconds = clock?.[1].split(':').reduce((total, part) => total * 60 + Number(part), 0)
  if (seconds === undefined || Math.abs(seconds * 1000 - pairedCue.sourceMs) > 20000) {
    throw new Error('The live subtitle clock did not move to the matched movie scene')
  }
  const header = document.querySelector('header').getBoundingClientRect()
  const badge = document.querySelector('#status').getBoundingClientRect()
  if (badge.right > header.right + 1 || header.height > 48 || playbackSeconds() === null) {
    throw new Error('The movie and calibration statuses should fit on one compact phone header')
  }
  await report('glasses', { text: pair.text, clock: clock[1], mode: mode(), status: status(), headerHeight: Math.round(header.height) })
  bilingual.click()
  // At a gap or a single-language cue, switching off may need no new device write.
  await until(() => {
    const phone = document.querySelector('#subtitle').textContent
    const expected = phone === '—' ? ' ' : wrapSubtitleRows([phone])
    return screen.subtitle === expected && !isBilingualCue(screen.subtitle)
  }, 'Showing the same target-language cue or gap on both displays')
  if (bilingual.getAttribute('aria-pressed') !== 'false' || mic || micOpens !== 2 || uploads !== 1 || jobs) {
    throw new Error('Turning off bilingual subtitles should only affect the display')
  }
  await report('bilingual', { on: pair.text, off: screen.subtitle })

  if (captureFixtureOnly || new URLSearchParams(location.search).has('calibration-only')) {
    await report('complete', { mic, micOpens, uploads, unexpectedMicOpens })
  } else {
    await select(missingTitle, missingTitle + ' (2026)')
    await until(() => mode() === '暂无字幕', 'Selected movie has no tracks')
    if (input.value !== missingTitle + ' (2026)' || mic || micOpens !== 2 || uploads !== 1 || quoteLookups || jobs) throw new Error('Missing subtitles changed the selection or started listening')
    await report('unavailable', { title: input.value, mic, micOpens, uploads, quoteLookups })

    await select(fixtureTitle, fixtureTitle + ' (2026)')
    if (await translationConfigured()) {
      await until(() => fixtureResult?.displayKind === 'translated', 'Complete Claude file', 75000)
      const lines = fixtureResult.displayLines
      if (jobs !== 1 || mic || unexpectedMicOpens || micOpens !== 2 || uploads !== 1 || quoteLookups || lines.length !== original.length || !lines.every((l, i) =>
        l.start === i * 60000 && l.end === i * 60000 + 58500 && /\p{Script=Han}/u.test(l.text))) throw new Error('Invalid translated SRT timeline')
      const srt = serializeSrt(lines)
      if (!srt.includes('00:05:00,000 --> 00:05:58,500') || !srt.includes(lines.at(-1).text)) throw new Error('The automatically saved subtitle file is incomplete')
      await report('complete', { provider: 'Anthropic Console', cues: lines.length, fileTranslationRequests: jobs,
        mic, micOpens, uploads, quoteLookups, first: lines[0].text, last: lines.at(-1).text, srt })
    } else {
      await until(() => mode() === '原文字幕' && !mic, 'English SRT fallback')
      if (unexpectedMicOpens || micOpens !== 2 || uploads !== 1 || quoteLookups || jobs) throw new Error('English-file fallback reopened the mic')
      await report('complete', { claude: 'skipped_missing_key', mode: mode(), mic, micOpens, uploads, quoteLookups })
    }
  }
} catch (error) {
  await report('failed', { message: error.message })
} finally {
  statusObserver?.disconnect()
  stopMonitoring?.()
}
