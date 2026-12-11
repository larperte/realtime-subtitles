import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { after, before, test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { getAdvW } from '@evenrealities/pretext'

const root = fileURLToPath(new URL('../', import.meta.url))
const env = await mkdtemp(join(tmpdir(), 'even-subtitle-test-'))
const films = [
  { id: 'tt0000101', name: 'One Film', releaseInfo: '1995' },
  { id: 'tt0000202', name: 'One Film', releaseInfo: '2015' },
]
const cue = 'We left our blue suitcase in the station'
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function gate() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}
function subtitles(id, lang) {
  const zh = lang === 'zhs'
  return [
    '1\n00:00:00,000 --> 00:00:01,000\n' + (zh ? '片头' + id : 'At the beginning'),
    '2\n00:00:01,000 --> 00:00:15,000\n' + (zh ? '第二句' + id : 'Our second line'),
    '3\n00:40:00,000 --> 00:40:05,000\n' + (zh ? '蓝色行李箱' + id : cue),
    '4\n00:40:05,000 --> 00:40:10,000\n' + (zh ? '下一句' + id : 'The next sentence'),
  ].join('\n\n')
}
let browser, server, base
async function testServer(settings) {
  const dir = await mkdtemp(join(env, 'server-'))
  await writeFile(join(dir, '.env'), settings)
  const instance = await createServer({
    root, configFile: false, envDir: dir, cacheDir: join(dir, 'vite'),
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, logLevel: 'error',
    resolve: { alias: { '@evenrealities/even_hub_sdk': join(root, 'tests/bridge.mjs') } },
  })
  await instance.listen()
  return instance
}
before(async () => {
  server = await testServer('VITE_HAS_STT=1\nVITE_HAS_SUB_REST=1\n')
  base = 'http://127.0.0.1:' + server.httpServer.address().port
  browser = await chromium.launch()
})
after(async () => { await browser?.close(); await server?.close(); await rm(env, { recursive: true, force: true }) })

async function launch(t, config = {}) {
  const context = await browser.newContext(config.touchPhone
    ? { viewport: { width: 375, height: 620 }, isMobile: true, hasTouch: true }
    : { viewport: { width: 390, height: 844 } })
  t.after(async () => {
    // Every character written to the glasses must exist in the G2 font (U+23F8 ⏸ does not).
    const frames = (await Promise.all(context.pages().map(p => p.evaluate(() => window.testGlasses?.frames ?? []).catch(() => [])))).flat()
    await context.close()
    const missing = new Set(frames.flatMap(f => [...String(f.content ?? '')]).filter(c => c >= ' ' && !getAdvW(c.codePointAt(0))))
    assert.deepEqual([...missing], [], 'Characters the G2 font cannot draw were sent to the glasses')
  })
  const page = await context.newPage()
  if (config.startupResult !== undefined) {
    await page.addInitScript(({ startupResult, rebuildFailure }) => {
      window.testStartupResult = startupResult
      window.testRebuildFailure = rebuildFailure
    }, { startupResult: config.startupResult, rebuildFailure: config.rebuildFailure })
  }
  if (config.denyMic) await page.addInitScript(() => { window.denyMic = true })
  if (config.simulator) await page.addInitScript(() => {
    window.micReportsState = true
    window.__TAURI__ = { core: { invoke() {} } }
    window.flutterBridge = window.flutter_inappwebview = {}
  })
  if (config.deviceStorageFailure) {
    await page.addInitScript(failure => { window.deviceStorageFailure = failure }, config.deviceStorageFailure)
  }
  const errors = [], calls = { stt: [], quotes: [], downloads: [], addons: [], translations: [], rest: [] }
  page.on('pageerror', e => errors.push(e.message))
  t.after(() => {
    assert.deepEqual(errors, [])
    assert.deepEqual(calls.quotes, [], 'The app must never request movie identification from dialogue')
  })
  const opts = Object.assign({
    transcript: cue, catalog: () => films,
    languages: ['eng', 'zhs'], translate: cues => cues.map((_, i) => '整轨译文' + (i + 1)), restStatus: 200,
  }, config)
  let origin = base
  if (config.settings !== undefined) {
    const instance = await testServer(config.settings)
    t.after(() => instance.close())
    origin = 'http://127.0.0.1:' + instance.httpServer.address().port
  }
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    const json = (data, status = 200) => route.fulfill({ json: data, status })
    if (url.hostname === 'v3-cinemeta.strem.io') {
      if (path.startsWith('/meta/')) return json({ meta: { runtime: opts.runtime?.(path.split('/').pop().slice(0, -5)) } })
      if (opts.catalogError) return json({}, 503)
      const query = decodeURIComponent(path.split('search=')[1].slice(0, -5))
      return json({ metas: await opts.catalog(query) })
    }
    if (url.hostname === 'opensubtitles-v3.strem.io') {
      const id = path.split('/').pop().split('.')[0]
      calls.addons.push(id)
      await opts.beforeAddon?.(id)
      return json({ subtitles: opts.releases?.(id) ?? opts.languages.map(lang => ({ lang, url: 'https://subs5.strem.io/' + id + '/' + lang })) }, opts.addonStatus ?? 200)
    }
    if (url.hostname === 'subs5.strem.io') {
      const [, id, lang] = path.split('/')
      calls.downloads.push({ id, lang })
      return route.fulfill({ body: opts.track?.(id, lang) ?? subtitles(id, lang), contentType: 'text/plain' })
    }
    if (path.startsWith('/opensubtitles/')) {
      calls.rest.push({ path, params: Object.fromEntries(url.searchParams), body: req.method() === 'POST' ? req.postDataJSON() : null, credentials: req.headers()['api-key'] })
      return json(opts.rest?.(url, req) ?? { data: [] }, opts.restStatus)
    }
    if (path.startsWith('/quodb/') || url.hostname.endsWith('quodb.com')) {
      calls.quotes.push(decodeURIComponent(path))
      return json({ numFound: 0, docs: [] })
    }
    if (path === '/api/speech') {
      const wav = req.postDataBuffer()
      calls.stt.push({ magic: wav.toString('ascii', 0, 4), rate: wav.readUInt32LE(24), channels: wav.readUInt16LE(22), bytes: wav.length,
        language: url.searchParams.get('language') })
      const transcript = opts.recognize ? await opts.recognize(calls.stt.length, wav) : opts.transcript
      return json({ results: { channels: [{ alternatives: [{ transcript, confidence: opts.confidence, words: opts.words }] }] } }, opts.sttStatus ?? 200)
    }
    if (path === '/api/translate-track') {
      if (req.method() === 'GET') return json({ configured: opts.translatorReady ?? config.settings === undefined })
      const body = req.postDataJSON()
      assert.deepEqual(Object.keys(body).sort(), ['at', 'cues', 'title'])
      assert.equal(req.headers()['x-api-key'], undefined)
      assert.equal(req.headers().authorization, undefined)
      calls.translations.push(body)
      if (opts.stream) return route.continue({ url: opts.stream })
      return json({ translations: await opts.translate(body.cues) }, opts.llmStatus ?? 200)
    }
    if (url.hostname === 'subtitle.test') return route.fulfill({ body: opts.directSrt ?? subtitles('direct', 'zhs') })
    if (url.origin !== origin) throw new Error('Unexpected external request ' + url.hostname)
    return route.continue()
  })
  await page.clock.install()
  await page.goto(origin)
  await page.waitForFunction(() => window.testGlasses && document.querySelector('#status')?.className !== 'status status-connecting')
  const status = () => page.locator('#status').textContent()
  const mode = name => page.waitForFunction(expected => document.querySelector('#mode').textContent === expected, name, { timeout: 6000 })
  const search = async (q = 'One') => {
    await page.getByLabel('搜索片名').fill(q)
    await page.locator('.movie-result').first().waitFor({ timeout: 4000 })
  }
  const pick = async (year = '1995', q) => {
    await search(q)
    await page.getByRole('button', { name: 'One Film (' + year + ')', exact: true }).click()
  }
  const speak = () => page.evaluate(() => window.testGlasses.speak())
  const mic = () => page.evaluate(() => window.testGlasses.mic)
  return { page, calls, opts, status, mode, search, pick, speak, mic }
}

test('startup and an unprompted device audio event leave the mic off and wait for an explicit choice', async t => {
  const { page, calls, mode, mic } = await launch(t)
  await mode('未指定影片')
  const { subtitle, calibration } = await page.evaluate(() => window.testGlasses.containers)
  assert.equal(await page.evaluate(() => window.testGlasses.rebuilds), 0)
  assert.equal(subtitle.containerID, 1)
  assert.equal(calibration.containerID, 2)
  assert.equal(calibration.content.trim(), '')
  assert.ok(calibration.yPosition >= 0 && calibration.height > 0)
  assert.ok(calibration.yPosition + calibration.height <= subtitle.yPosition)
  assert.ok(subtitle.yPosition + subtitle.height <= 288)
  await page.evaluate(() => {
    window.testGlasses.emit({ textEvent: {} })
    window.testGlasses.emit({ audioEvent: { audioPcm: new Uint8Array(32000).fill(47) } })
  })
  await page.clock.fastForward(60000)
  assert.equal(await page.locator('#status').innerText(), '')
  assert.equal(await mic(), false)
  assert.deepEqual(await page.evaluate(() => window.testGlasses.micRequests.filter(Boolean)), [])
  assert.deepEqual(calls.addons, [])
  assert.deepEqual(calls.stt, [])
  assert.equal(calls.translations.length, 0)
  assert.equal(await page.getByRole('button', { name: /自动识片/ }).count(), 0)
  assert.ok(await page.locator('#correct').isDisabled())
})

test('a reloaded WebView upgrades an existing subtitle-only glasses page before sampling', async t => {
  const { page, mode, pick, status } = await launch(t, { startupResult: 1 })
  await mode('未指定影片')
  assert.equal(await status(), '')
  assert.equal(await page.evaluate(() => window.testGlasses.rebuilds), 1)
  await pick(); await mode('影片字幕')
  await page.clock.runFor(160)
  await page.locator('#correct').click()
  assert.deepEqual(await readGlasses(page), ['片头tt0000101', '采样中'])
  await page.clock.fastForward(1300); await page.clock.runFor(180)
  assert.deepEqual(await readGlasses(page), ['第二句tt0000101', '采样中'])
})

for (const startup of [
  { name: 'a rejected rebuild', startupResult: 1, rebuildFailure: true, rebuilds: 1 },
  { name: 'an unrelated startup error', startupResult: 2, rebuilds: 0 },
]) {
  test(startup.name + ' leaves the glasses connection failure visible', async t => {
    const { page, status, pick, mode } = await launch(t, startup)
    assert.equal(await status(), '眼镜连接失败')
    assert.equal(await page.evaluate(() => window.testGlasses.rebuilds), startup.rebuilds)
    assert.equal(await page.evaluate(() => Object.hasOwn(window.testGlasses.containers, 'calibration')), false)
    await pick(); await mode('影片字幕')
    await page.clock.fastForward(1200)
    assert.equal(await page.locator('#subtitle').innerText(), '第二句tt0000101')
    assert.ok(await page.locator('#correct').isDisabled())
    await page.locator('#correct').evaluate(button => button.click())
    assert.equal(await page.evaluate(() => window.testGlasses.micRequests.includes(true)), false)
  })
}

for (const [name, replies] of [
  ['a dropped write is retried before opening the microphone', [false]],
  ['two failed writes leave the microphone closed and restore the clock', [false, 'throw']],
]) {
  test('sampling feedback: ' + name, async t => {
    const { page, mode, pick, mic, status, calls } = await launch(t)
    await pick(); await mode('影片字幕')
    await page.evaluate(replies => { window.testGlasses.samplingReplies.push(...replies) }, replies)
    await page.locator('#correct').click()
    await page.waitForFunction(() => window.testGlasses.samplingWrites === 2)
    if (replies.length === 1) {
      assert.equal(await mic(), true)
      assert.deepEqual(await page.evaluate(() => window.testGlasses.statusAtMicOpen), ['采样中'])
    } else {
      await page.getByText('眼镜提示未显示', { exact: true }).waitFor()
      assert.equal(await mic(), false)
      assert.deepEqual(await page.evaluate(() => window.testGlasses.statusAtMicOpen), [])
      assert.equal(calls.stt.length, 0)
      await page.clock.fastForward(2300)
      assert.match(await status(), /^播放中 00:0[23]$/)
    }
  })
}

test('the small phone header displays short plain-text status messages in normal and error states', async t => {
  const { page, pick, mode, status, speak } = await launch(t, { sttStatus: 503 })
  await page.setViewportSize({ width: 320, height: 568 })
  await mode('未指定影片')
  assert.equal(await status(), '')
  assert.ok(await page.locator('#status').isHidden())
  await pick(); await mode('影片字幕')
  for (const expected of ['播放中 00:00', '语音识别失败']) {
    if (expected === '语音识别失败') {
      await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
    }
    await page.getByText(expected, { exact: true }).waitFor()
    const header = await page.locator('header').evaluate(el => {
      const width = document.documentElement.clientWidth
      return [...el.querySelectorAll('#mode, #status')].map(label => {
        const css = getComputedStyle(label), rect = label.getBoundingClientRect()
        return { text: label.innerText, plain: css.backgroundColor === 'rgba(0, 0, 0, 0)' &&
          [css.borderTopWidth, css.borderRightWidth, css.borderBottomWidth, css.borderLeftWidth].every(x => x === '0px'),
        fits: rect.width > 0 && rect.left >= 0 && rect.right <= width && label.scrollWidth <= label.clientWidth + 1 }
      })
    })
    assert.deepEqual(header, [
      { text: '影片字幕', plain: true, fits: true }, { text: expected, plain: true, fits: true },
    ])
  }
})

test('a legacy preconfigured film also waits for a manual selection', async t => {
  const { calls, mode, pick, mic } = await launch(t, { settings: 'VITE_MOVIE_QUERY=One Film 1995\nVITE_HAS_STT=1\n' })
  await mode('未指定影片')
  assert.deepEqual(calls.addons, []); assert.equal(await mic(), false)
  await pick('2015'); await mode('影片字幕')
  assert.deepEqual(calls.addons, ['tt0000202'])
})

test('loading a manually selected film keeps the mic off and starts the track from the beginning', async t => {
  const hold = gate(), started = gate()
  const { page, calls, mode, pick, mic } = await launch(t, { beforeAddon: async () => { started.release(); await hold.promise } })
  await pick(); await started.promise
  await mode('加载字幕中')
  assert.ok(await page.locator('#status').isHidden())
  await page.clock.fastForward(9000)
  assert.equal(await mic(), false)
  hold.release(); await mode('影片字幕')
  assert.match(await page.locator('#subtitle').innerText(), /片头/)
  await page.clock.fastForward(2500)
  assert.match(await page.locator('#subtitle').innerText(), /第二句/)
  assert.deepEqual(await page.evaluate(() => window.testGlasses.micRequests.filter(Boolean)), [])
  assert.deepEqual(calls.stt, [])
})

test('manual search disambiguates releases, caches by IMDb ID and changes only on a new selection', async t => {
  const { page, calls, mode, pick, mic } = await launch(t)
  await pick('2015'); await mode('影片字幕')
  assert.equal(await mic(), false)
  assert.deepEqual(calls.addons, ['tt0000202'])
  assert.match(await page.locator('#subtitle').innerText(), /tt0000202/)
  await page.reload(); await pick('2015'); await mode('影片字幕')
  assert.equal(calls.downloads.length, 2)
  assert.equal(await page.locator('#subtitle').innerText(), '片头tt0000202')
  assert.equal(calls.translations.length, 0)
  assert.equal(await page.getByRole('button', { name: /自动识片/ }).count(), 0)
  await pick('1995'); await mode('影片字幕')
  assert.deepEqual(calls.addons, ['tt0000202', 'tt0000101'])
})

const dialogueTracks = {
  ja: { code: 'jpn', opening: '列車が着きました。', line: '青い封筒は駅の窓口に預けてあります。' },
  ko: { code: 'kor', opening: '열차가 도착했습니다.', line: '파란 봉투는 역무실의 작은 서랍에 들어 있습니다.' },
}

// Same IMDb ID and frame rate, with a shared line occurring at a different
// time in each cut. The first provider result is deliberately the extended cut.
const filmCuts = {
  extended: { name: 'Extended Edition', chinese: '加长', minute: '47' },
  theatrical: { name: 'Theatrical Cut', chinese: '院线', minute: '40' },
  director: { name: "Director's Cut", chinese: '导演', minute: '53' },
}

function cutFiles(id, files) {
  return files.map(file => {
    const [cut, lang] = file.split('-')
    return { lang, url: 'https://subs5.strem.io/' + id + '/' + file, fpsMilli: 23976,
      movieReleaseName: 'One Film (1995) ' + filmCuts[cut].name }
  })
}

function cutSubtitles(_id, file) {
  const [cut, lang] = file.split('-')
  const { name, chinese, minute } = filmCuts[cut]
  return [
    '1\n00:00:00,000 --> 00:10:00,000\n' + (lang === 'zhs' ? chinese + '版开场' : name + ' opening'),
    '2\n00:' + minute + ':00,000 --> 00:' + minute + ':30,000\n' + (lang === 'zhs' ? chinese + '版行李箱' : cue),
  ].join('\n\n')
}

async function waitForSubtitle(page, text) {
  await page.waitForFunction(expected => document.getElementById('subtitle').textContent.includes(expected), text, { timeout: 3000 })
}

// A full film with dialogue in every quarter, so a matching opening alone
// cannot make a subtitle file from a different cut look compatible.
function playbackFile(format, text, timeShift = () => 0) {
  const stamp = ms => {
    const time = new Date(ms).toISOString().slice(11, 23)
    return format === 'srt' ? time.replace('.', ',') : time
  }
  const blocks = Array.from({ length: 80 }, (_, i) => {
    const start = i * 60000 + timeShift(i)
    return [i + 1, stamp(start) + ' --> ' + stamp(start + 6000), text(i)].join('\n')
  })
  return (format === 'vtt' ? 'WEBVTT\n\n' : '') + blocks.join('\n\n')
}

test('an English SRT attached before picking the film pairs with existing Chinese on the same timeline', async t => {
  const english = i => 'That is our recording number ' + i + '.'
  const chinese = i => '这就是我们的第' + i + '段录音。'
  const { page, pick, mode, calls } = await launch(t, {
    languages: ['zhs', 'eng'], track: (id, lang) => lang === 'zhs' ? playbackFile('srt', chinese) : subtitles(id, lang),
  })
  await page.getByText('使用片源字幕', { exact: true }).click()
  await page.locator('#playbackFile').setInputFiles({
    name: 'My copy.en.srt', mimeType: 'application/x-subrip', buffer: Buffer.from(playbackFile('srt', english)),
  })
  await pick()
  await mode('影片字幕')
  assert.deepEqual(calls.downloads.map(d => d.lang), ['zhs'])
  assert.equal(calls.rest.filter(r => r.params.languages === 'en').length, 0)
  assert.equal(calls.translations.length, 0)
  await page.locator('#bilingual').click()
  await seekFromPhone(page, '1:15:01')
  await waitForSubtitle(page, chinese(75) + '\n' + english(75))
  assert.ok(await page.locator('#correct').isEnabled())
})

test('attaching playback English after downloading Chinese reuses the cached matching Chinese file without a second download', async t => {
  const english = i => 'We saved a seat for passenger ' + i + '.'
  const chinese = i => '我们替第' + i + '位乘客留了座。'
  const { page, pick, mode, calls } = await launch(t, {
    languages: ['zhs'], track: () => playbackFile('srt', chinese),
  })
  await pick()
  await mode('影片字幕')
  assert.equal(await page.locator('#subtitle').innerText(), chinese(0))
  assert.ok(await page.locator('#correct').isDisabled())
  assert.deepEqual(calls.downloads.map(d => d.lang), ['zhs'])
  await page.getByText('使用片源字幕', { exact: true }).click()
  await page.locator('#playbackFile').setInputFiles({
    name: 'Local playback.srt', mimeType: 'application/x-subrip', buffer: Buffer.from(playbackFile('srt', english)),
  })
  await page.locator('#bilingual:not(:disabled)').click()
  await seekFromPhone(page, '1:17:01')
  await waitForSubtitle(page, chinese(77) + '\n' + english(77))
  assert.deepEqual(calls.downloads.map(d => d.lang), ['zhs'])
  assert.equal(calls.translations.length, 0)
})

test('the same imported English track keeps its Chinese translation across dialogue languages with providers and translation offline', async t => {
  const { page, pick, mode, calls, opts, speak } = await launch(t, { languages: [] })
  const language = page.locator('#dialogueLanguage')
  await language.selectOption('ko')
  await page.getByText('使用片源字幕', { exact: true }).click()
  await page.locator('#playbackFile').setInputFiles({
    name: 'Same film.en.srt', mimeType: 'application/x-subrip', buffer: Buffer.from(subtitles('upload', 'eng')),
  })
  await pick()
  await mode('影片字幕')
  assert.equal(await page.locator('#subtitle').innerText(), '整轨译文1')
  assert.ok(await page.locator('#correct').isDisabled())
  assert.equal(calls.translations.length, 1)

  opts.addonStatus = 503
  opts.restStatus = 503
  opts.translatorReady = false
  opts.llmStatus = 503
  await language.selectOption('en')
  await page.locator('#bilingual:not(:disabled)').click({ timeout: 3500 })
  await waitForSubtitle(page, '整轨译文1\nAt the beginning')
  await page.reload()
  await language.selectOption('en')
  await pick()
  await mode('影片字幕')
  await page.locator('#correct').click()
  await speak()
  await page.clock.fastForward(3400)
  await page.getByText('校正完成', { exact: true }).waitFor({ timeout: 2500 })
  await waitForSubtitle(page, '整轨译文3')
  assert.equal(calls.translations.length, 1)
  assert.deepEqual(calls.stt.map(request => request.language), ['en'])
})

test('a Japanese film plays a translation of its attached English VTT and keeps it scoped to its film and cut', async t => {
  const english = i => 'We made it to the station in time for train ' + i + '.'
  const { page, pick, mode, calls, mic, opts } = await launch(t, {
    languages: [],
    track: (_id, file) => playbackFile('srt',
      i => file.endsWith('jpn') ? '今なら電車に間に合います。' : '来得及搭上第' + i + '班火车。',
      i => i < 20 ? 0 : 22000),
  })
  const edition = page.locator('#filmEdition')
  const language = page.locator('#dialogueLanguage')
  await language.selectOption('ja')
  await edition.selectOption('theatrical')
  await pick()
  await mode('暂无字幕')
  // Both listings claim this same cut and match the opening; their timings
  // diverge from the playback copy after the first act.
  opts.releases = id => cutFiles(id, ['theatrical-zhs', 'theatrical-jpn'])
  await page.getByText('使用片源字幕', { exact: true }).click()
  await page.locator('#playbackFile').setInputFiles({
    name: 'Streaming captions.vtt', mimeType: 'text/vtt', buffer: Buffer.from(playbackFile('vtt', english)),
  })
  await mode('影片字幕')
  assert.deepEqual(calls.translations.map(r => r.cues), [Array.from({ length: 80 }, (_, i) => (
    { start: i * 60000, end: i * 60000 + 6000, text: english(i) }
  ))])
  assert.ok(await page.locator('#correct').isDisabled())
  assert.equal(await mic(), false)
  opts.releases = () => []
  await edition.selectOption('extended')
  await mode('暂无字幕')
  await edition.selectOption('theatrical')
  await mode('影片字幕')
  await pick('2015')
  await mode('暂无字幕')
  await page.reload()
  await language.selectOption('ja')
  await edition.selectOption('theatrical')
  await pick()
  await mode('影片字幕')
  await seekFromPhone(page, '1:19:01')
  await waitForSubtitle(page, '整轨译文80')
  assert.equal(calls.translations.length, 1)
  assert.equal(calls.stt.length, 0)
})

test('rejecting a file that is not an original track keeps the paused subtitles and accepts a corrected file of the same name', async t => {
  const { page, pick, mode, calls, status } = await launch(t, { languages: [] })
  const input = page.locator('#playbackFile')
  const detail = page.locator('#playbackFileDetail')
  const attach = body => input.setInputFiles({
    name: 'Feature.en.srt', mimeType: 'application/x-subrip', buffer: Buffer.from(body),
  })
  const good = subtitles('feature', 'eng')
  await page.getByText('使用片源字幕', { exact: true }).click()
  await attach(good)
  await pick()
  await mode('影片字幕')
  await seekFromPhone(page, '40:01')
  await page.locator('#pausePlayback').click()
  const paused = await status()
  await attach(playbackFile('srt', () => '这个文件是中文。'))
  await detail.filter({ hasText: '只支持英语、日语或韩语字幕' }).waitFor()
  await mode('影片字幕')
  await page.clock.fastForward(3500)
  assert.equal(await status(), paused)
  assert.equal(await page.locator('#subtitle').innerText(), '整轨译文3')
  await attach(good)
  await page.waitForFunction(() => document.querySelector('#playbackFileDetail').textContent === 'Feature.en.srt')
  await mode('影片字幕')
  assert.equal(await status(), paused)
  assert.equal(await page.locator('#subtitle').innerText(), '整轨译文3')
  assert.equal(calls.translations.length, 1)
})

test('attached English supplies the translation while same-timeline Japanese supplies bilingual playback and microphone correction', async t => {
  const english = i => 'Take the train to the station at platform ' + i + '.'
  const japanese = i => i === 40 ? dialogueTracks.ja.line : '次の電車は何時に到着しますか。'
  const { page, pick, mode, calls, speak } = await launch(t, {
    languages: ['jpn'], track: () => playbackFile('srt', japanese), transcript: dialogueTracks.ja.line,
  })
  await page.locator('#dialogueLanguage').selectOption('ja')
  await page.getByText('使用片源字幕', { exact: true }).click()
  await page.locator('#playbackFile').setInputFiles({
    name: 'My movie.en.srt', mimeType: 'application/x-subrip', buffer: Buffer.from(playbackFile('srt', english)),
  })
  await pick()
  await mode('影片字幕')
  assert.deepEqual(calls.translations.map(body => body.cues.map(line => line.text)), [Array.from({ length: 80 }, (_, i) => english(i))])
  await page.locator('#bilingual').click()
  await page.locator('#correct').click()
  await speak()
  await page.clock.fastForward(3400)
  await page.getByText('校正完成', { exact: true }).waitFor({ timeout: 2500 })
  await waitForSubtitle(page, '整轨译文41\n' + dialogueTracks.ja.line)
  assert.deepEqual(calls.stt.map(request => request.language), ['ja'])
})

test('an attached Japanese file is translated ahead of an online English file and the phone names its origin', async t => {
  const japanese = i => '次の電車は' + i + '時に到着しますか。'
  const { page, pick, mode, calls } = await launch(t, { languages: ['eng'] })
  await page.locator('#dialogueLanguage').selectOption('ja')
  await page.getByText('使用片源字幕', { exact: true }).click()
  await page.locator('#playbackFile').setInputFiles({
    name: '片源.ja.srt', mimeType: 'application/x-subrip', buffer: Buffer.from(playbackFile('srt', japanese)),
  })
  await pick()
  await mode('影片字幕')
  assert.deepEqual(calls.translations.map(body => body.cues.map(line => line.text)), [Array.from({ length: 80 }, (_, i) => japanese(i))])
  assert.match(await page.locator('#editionDetail').innerText(), /翻译原文：片源自带字幕/)
  assert.ok(await page.locator('#correct').isEnabled())
})

test('Chinese that stops halfway gives way to a full translation, and the phone marks an unconfirmed original', async t => {
  const { page, pick, mode, calls } = await launch(t, {
    languages: ['zhs', 'eng'], runtime: () => '82 min',
    track: (_id, lang) => lang === 'zhs' ? playbackFile('srt', i => '上半部第' + i + '句').split('\n\n').slice(0, 38).join('\n\n') :
      playbackFile('srt', i => 'We keep talking until the end ' + i + '.'),
  })
  await pick()
  await mode('影片字幕')
  assert.equal(calls.translations.length, 1)
  assert.match(await page.locator('#editionDetail').innerText(), /翻译原文：来源未确认/)
  await seekFromPhone(page, '1:15:01')
  await waitForSubtitle(page, '整轨译文76')
  await page.reload()
  await pick()
  await mode('影片字幕')
  assert.match(await page.locator('#editionDetail').innerText(), /翻译原文：来源未确认/)
  assert.equal(calls.translations.length, 1)
})

test('a half film cached by an older version is replaced by a full translation', async t => {
  const half = playbackFile('srt', i => '上半部第' + i + '句').split('\n\n').slice(0, 38).join('\n\n')
  const { page, pick, mode, calls, opts } = await launch(t, { languages: ['zhs'], track: () => half })
  await pick()
  await mode('影片字幕')
  assert.equal(calls.translations.length, 0)
  opts.languages = ['zhs', 'eng']
  opts.runtime = () => '82 min'
  opts.track = (_id, lang) => lang === 'zhs' ? half : playbackFile('srt', i => 'We keep talking until the end ' + i + '.')
  await page.reload()
  await pick()
  await mode('影片字幕')
  await page.waitForFunction(() => document.querySelector('#editionDetail').textContent.includes('翻译原文'))
  assert.equal(calls.translations.length, 1)
})

test('half a film is still shown, with a note, when nothing else exists', async t => {
  const { page, pick, mode, calls } = await launch(t, {
    languages: ['zhs'], runtime: () => '82 min',
    track: () => playbackFile('srt', i => '上半部第' + i + '句').split('\n\n').slice(0, 38).join('\n\n'),
  })
  await pick()
  await mode('影片字幕')
  await waitForSubtitle(page, '上半部第0句')
  assert.match(await page.locator('#editionDetail').innerText(), /只找到部分字幕/)
  assert.equal(calls.translations.length, 0)
})

test('film cut selection keeps the playhead and isolates the cache, bilingual display and calibration', async t => {
  const { page, pick, mode, calls, status, speak } = await launch(t, {
    releases: id => cutFiles(id, ['extended-zhs', 'director-eng', 'theatrical-eng', 'extended-eng', 'director-zhs', 'theatrical-zhs']),
    track: cutSubtitles,
  })
  const selector = page.locator('#filmEdition')
  await pick(); await mode('影片字幕')
  assert.equal(await selector.count(), 1, 'The selected movie must offer a film cut selector')
  assert.equal(await selector.inputValue(), 'auto')
  await page.locator('#bilingual').click()
  const automatic = await page.locator('#subtitle').innerText()
  assert.ok(Object.values(filmCuts).some(cut => automatic === cut.chinese + '版开场\n' + cut.name + ' opening'),
    'Automatic mode should pair files from the same cut')
  await page.locator('#bilingual').click()
  await selector.selectOption('theatrical')
  await waitForSubtitle(page, '院线版开场')
  await page.locator('#bilingual').click()
  await waitForSubtitle(page, 'Theatrical Cut opening')
  await seekFromPhone(page, '03:00'); await page.locator('#pausePlayback').click()
  const frozen = await status()
  const previousDownloads = calls.downloads.length
  for (const cut of ['director', 'extended', 'theatrical']) {
    await selector.selectOption(cut)
    await waitForSubtitle(page, filmCuts[cut].chinese + '版开场\n' + filmCuts[cut].name + ' opening')
    assert.equal(await status(), frozen)
    assert.equal(await page.locator('#pausePlayback').innerText(), '恢复播放')
    await page.clock.runFor(180)
    assert.equal((await readGlasses(page))[1], 'Ⅱ暂停中')
  }
  assert.ok(calls.downloads.length > previousDownloads)
  assert.equal(calls.downloads.slice(previousDownloads).filter(d => d.lang.startsWith('theatrical-')).length, 0)
  await page.locator('#pausePlayback').click()
  await page.clock.fastForward(2300)
  assert.match(await status(), /^播放中 03:0[23]$/)
  for (const cut of ['theatrical', 'director', 'extended']) {
    // Going back to 03:00 also makes a wrong jump to the previous cut observable.
    await seekFromPhone(page, '03:00')
    await selector.selectOption(cut)
    await waitForSubtitle(page, filmCuts[cut].name + ' opening')
    await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
    await page.getByText('校正完成', { exact: true }).waitFor({ timeout: 2500 })
    assert.equal(await page.locator('#subtitle').innerText(), filmCuts[cut].chinese + '版行李箱\n' + cue)
    assert.match(await page.locator('#source').innerText(), new RegExp('^\\[' + filmCuts[cut].minute + ':'))
  }
  assert.equal(calls.stt.length, 3)
  assert.equal(calls.translations.length, 0)
})

test('missing film cut cannot display, translate or calibrate against the previously playing version', async t => {
  const { page, pick, mode, calls } = await launch(t, {
    releases: id => cutFiles(id, ['extended-zhs', 'extended-eng']),
    track: cutSubtitles,
  })
  await pick(); await mode('影片字幕')
  await waitForSubtitle(page, '加长版开场')
  await page.locator('#filmEdition').selectOption('theatrical')
  await mode('暂无字幕')
  assert.ok(await page.locator('#correct').isDisabled())
  assert.ok(await page.locator('#bilingual').isDisabled())
  assert.doesNotMatch(await page.locator('#subtitle').innerText(), /加长/)
  const feedback = await page.locator('#status, #editionDetail, #calibrationDetail, #mode, #source, #subtitle').allTextContents()
  assert.match(feedback.join(' '), /院线|公映/)
  assert.equal(calls.translations.length + calls.stt.length, 0)
})

test('a film cut with only its original translates that complete original even when another cut has Chinese', async t => {
  const { page, pick, mode, calls } = await launch(t, {
    releases: id => cutFiles(id, ['extended-zhs', 'extended-eng', 'theatrical-eng']),
    track: cutSubtitles,
  })
  await pick(); await mode('影片字幕')
  await page.locator('#filmEdition').selectOption('theatrical')
  await waitForSubtitle(page, '整轨译文1')
  assert.equal(calls.translations.length, 1)
  assert.deepEqual(calls.translations[0].cues, [
    { start: 0, end: 600000, text: 'Theatrical Cut opening' },
    { start: 2400000, end: 2430000, text: cue },
  ])
  assert.equal(calls.stt.length, 0)
})

test('an unreadable Chinese subtitle falls back to the English file from the selected cut', async t => {
  const { page, pick, mode, calls } = await launch(t, {
    releases: id => cutFiles(id, ['extended-zhs', 'theatrical-zhs', 'theatrical-eng']),
    track: (id, file) => file === 'theatrical-zhs' ? 'No subtitle content available' : cutSubtitles(id, file),
  })
  await page.locator('#filmEdition').selectOption('theatrical')
  await pick()
  await mode('影片字幕')
  assert.equal(await page.locator('#subtitle').innerText(), '整轨译文1')
  assert.deepEqual(calls.downloads.map(d => d.lang).sort(), ['theatrical-eng', 'theatrical-zhs'])
  assert.deepEqual(calls.translations.map(request => request.cues), [[
    { start: 0, end: 600000, text: 'Theatrical Cut opening' },
    { start: 2400000, end: 2430000, text: cue },
  ]])
  assert.equal(calls.stt.length, 0)
})

test('a film cut can pair an unlabelled Chinese file with its identified original using timing across the whole track', async t => {
  const srtTime = ms => new Date(ms).toISOString().slice(11, 23).replace('.', ',')
  const { page, pick, mode, calls } = await launch(t, {
    releases: id => [
      ...cutFiles(id, ['extended-zhs', 'theatrical-eng']),
      { lang: 'zhs', url: 'https://subs5.strem.io/' + id + '/disc-zh', fpsMilli: 23976, movieReleaseName: 'One.Film.R3.TW.DVD' },
    ],
    track(id, file) {
      if (file === 'extended-zhs') return cutSubtitles(id, file)
      return Array.from({ length: 120 }, (_, i) => {
        const ms = i * 60000 + (i % 5) * 1000
        return [i + 1, srtTime(ms) + ' --> ' + srtTime(ms + 6000),
          file === 'disc-zh' ? '影碟中文字幕第' + i + '句' : 'Original spoken line ' + i].join('\n')
      }).join('\n\n')
    },
  })
  await pick(); await mode('影片字幕')
  await page.locator('#filmEdition').selectOption('theatrical')
  await waitForSubtitle(page, '影碟中文字幕第0句')
  await page.locator('#bilingual').click()
  await seekFromPhone(page, '1:20:01')
  await waitForSubtitle(page, '影碟中文字幕第80句\nOriginal spoken line 80')
  assert.ok(await page.locator('#correct').isEnabled())
  assert.equal(calls.translations.length, 0)
})

test('a pending correction from a previous film cut cannot move the selected version', async t => {
  const started = gate(), release = gate()
  t.after(() => release.release())
  const { page, pick, mode, speak, status } = await launch(t, {
    releases: id => cutFiles(id, ['extended-zhs', 'extended-eng', 'theatrical-zhs', 'theatrical-eng']),
    track: cutSubtitles,
    recognize: async () => { started.release(); await release.promise; return cue },
  })
  await pick(); await mode('影片字幕')
  await page.locator('#filmEdition').selectOption('extended')
  await waitForSubtitle(page, '加长版开场')
  await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
  await started.promise
  await page.locator('#filmEdition').selectOption('theatrical')
  await waitForSubtitle(page, '院线版开场')
  release.release()
  await page.clock.runFor(500)
  assert.match(await status(), /^播放中 00:/)
  assert.equal(await page.locator('#subtitle').innerText(), '院线版开场')
})

test('manual film cut selection plays the exact unlabelled file and reports when a different file is broken', async t => {
  const { page, pick, mode, calls } = await launch(t, {
    releases: id => [
      ...cutFiles(id, ['extended-zhs', 'extended-eng']),
      ...['Northwind', 'Archive'].map(name => ({
        lang: 'zhs', url: 'https://subs5.strem.io/' + id + '/' + name, fpsMilli: 23976,
        movieReleaseName: 'One.Film.1995.' + name + '.BluRay',
      })),
    ],
    rest(url, req) {
      if (url.pathname.endsWith('/download')) {
        return { link: 'https://subs5.strem.io/' + films[0].id + '/' + (req.postDataJSON().file_id === 822 ? 'Sunrise' : 'Archive') }
      }
      if (!url.searchParams.get('languages')?.includes('zh-cn')) return { data: [] }
      const second = url.searchParams.get('page') === '2'
      return { total_pages: 2, data: [{ attributes: {
        language: 'zh-cn', fps: 23.976, release: second ? 'One.Film.1995.Sunrise.BluRay' : 'One.Film.1995.FirstPage',
        files: [{ file_id: second ? 822 : 821 }], feature_details: { imdb_id: 101 },
      } }] }
    },
    track(id, file) {
      if (file === 'Archive') return 'broken subtitle file'
      if (file === 'Northwind' || file === 'Sunrise') {
        return '1\n00:00:00,000 --> 00:01:30,000\n' + file + '文件的片头\n\n' +
          '2\n01:40:00,000 --> 01:40:10,000\n所选文件的最后一句'
      }
      return cutSubtitles(id, file)
    },
  })
  await pick(); await mode('影片字幕')
  const downloadsBefore = calls.downloads.length
  await page.locator('#filmEdition').selectOption('manual')
  const list = page.locator('#subtitleFile')
  const valueFor = async name => {
    const option = list.locator('option').filter({ hasText: name })
    await option.waitFor({ state: 'attached', timeout: 3000 })
    return option.getAttribute('value')
  }
  const northwind = await valueFor('Northwind')
  assert.equal(calls.downloads.length, downloadsBefore, 'Listing versions should only read metadata')
  assert.ok(await page.locator('#correct').isDisabled())
  await list.selectOption(northwind)
  await waitForSubtitle(page, 'Northwind文件的片头')
  // The only English track is a different cut ending an hour earlier.
  assert.ok(await page.locator('#correct').isDisabled())
  await list.selectOption(await valueFor('Sunrise'))
  await waitForSubtitle(page, 'Sunrise文件的片头')
  assert.ok(calls.rest.some(r => r.params.page === '2'), 'Only the second REST page advertises the selected release')
  assert.deepEqual(calls.rest.filter(r => r.body).map(r => r.body.file_id), [822])
  await list.selectOption(northwind)
  await waitForSubtitle(page, 'Northwind文件的片头')
  await list.selectOption(await valueFor('Archive'))
  await mode('暂无字幕')
  assert.doesNotMatch(await page.locator('#subtitle').innerText(), /Northwind|Sunrise|加长/)
  assert.equal(calls.translations.length + calls.stt.length, 0)
})

for (const stage of ['file list', 'file lookup']) {
  test('a late manual film cut ' + stage + ' for the previous movie cannot replace the current choices or consume another download', async t => {
    const started = gate(), release = gate()
    t.after(() => release.release())
    let holdFirstList = false
    const { page, pick, mode, calls } = await launch(t, {
      releases: id => id === films[0].id ? [] : [
        { lang: 'zhs', url: 'https://subs5.strem.io/' + id + '/zhs', movieReleaseName: 'West.Disc.1080p' },
      ],
      rest(url) {
        if (url.pathname.endsWith('/download')) return { link: 'https://subs5.strem.io/' + films[0].id + '/zhs' }
        if (url.searchParams.get('imdb_id') === '101' && url.searchParams.get('languages')?.includes('zh-cn')) {
          return { data: [{ attributes: { language: 'zh-cn', release: 'East.Disc.1080p',
            files: [{ file_id: 918 }], feature_details: { imdb_id: 101 } } }] }
        }
        return { data: [] }
      },
      async beforeAddon(id) {
        if (id === films[0].id && holdFirstList) { started.release(); await release.promise }
      },
    })
    await pick(); await mode('影片字幕')
    const list = page.locator('#subtitleFile')
    const firstDownloads = () => calls.rest.filter(call => call.body?.file_id === 918).length
    assert.equal(firstDownloads(), 1)
    holdFirstList = stage === 'file list'
    await page.locator('#filmEdition').selectOption('manual')
    if (stage === 'file lookup') {
      const east = list.locator('option').filter({ hasText: 'East' })
      await east.waitFor({ state: 'attached', timeout: 3000 })
      holdFirstList = true
      await list.selectOption(await east.getAttribute('value'))
    }
    await started.promise
    await pick('2015')
    const west = list.locator('option').filter({ hasText: 'West' })
    await west.waitFor({ state: 'attached', timeout: 3000 })
    const westId = await west.getAttribute('value')
    await list.selectOption(westId); await mode('影片字幕')
    await waitForSubtitle(page, '片头' + films[1].id)
    release.release()
    await page.clock.runFor(250)
    assert.equal(await list.inputValue(), westId)
    assert.equal(await list.locator('option').filter({ hasText: 'East' }).count(), 0)
    assert.equal(await page.locator('#subtitle').innerText(), '片头' + films[1].id)
    assert.equal(firstDownloads(), 1, 'An abandoned movie must not spend another REST download')
    assert.equal(calls.translations.length, 0)
  })
}

function dialogueSubtitles(id, code) {
  const track = Object.values(dialogueTracks).find(track => track.code === code)
  if (!track) return subtitles(id, code)
  return subtitles(id, code).replace('At the beginning', track.opening).replace(cue, track.line)
}

for (const [language, track] of Object.entries(dialogueTracks)) {
  test('choosing ' + language + ' uses its actual subtitles and speech language to calibrate', async t => {
    const { page, calls, pick, mode, speak } = await launch(t, {
      languages: ['eng', 'jpn', 'kor', 'zhs'], transcript: track.line,
      track: dialogueSubtitles,
    })
    await page.locator('#dialogueLanguage').selectOption(language)
    await pick(); await mode('影片字幕')
    assert.deepEqual(calls.downloads.map(d => d.lang), ['zhs', track.code])
    await page.locator('#bilingual').click()
    await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
    await page.getByText('校正完成', { exact: true }).waitFor({ timeout: 2500 })
    assert.equal((await page.locator('#subtitle').textContent()).trim(), '蓝色行李箱tt0000101\n' + track.line)
    assert.deepEqual(calls.stt.map(s => s.language), [language])
    assert.equal(calls.translations.length, 0)
  })

  test('choosing ' + language + ' translates the complete original once when Chinese is unavailable', async t => {
    const { page, calls, pick, mode } = await launch(t, { languages: [track.code, 'eng'], track: dialogueSubtitles })
    await page.locator('#dialogueLanguage').selectOption(language)
    await pick(); await mode('影片字幕')
    assert.equal(calls.translations.length, 1)
    const translatedCues = calls.translations[0].cues
    assert.equal(translatedCues.length, 4)
    assert.equal(translatedCues[0].text, track.opening)
    assert.deepEqual(translatedCues[2], { start: 2400000, end: 2405000, text: track.line })
    assert.deepEqual(calls.downloads.map(d => d.lang), [track.code])
    assert.equal(calls.stt.length, 0)
  })

  test('choosing ' + language + ' rejects mislabeled tracks and keeps traditional Chinese in a bilingual file', async t => {
    const { page, calls, pick, mode } = await launch(t, {
      releases: id => [['zhs', 'japanese'], ['zht', 'traditional'], [track.code, 'english'], [track.code, 'original']]
        .map(([lang, file]) => ({ lang, url: 'https://subs5.strem.io/' + id + '/' + file })),
      track(id, file) {
        if (file === 'japanese') return dialogueSubtitles(id, 'jpn')
        if (file === 'traditional') return subtitles(id, 'zhs').replace('片头' + id, '開場字幕\n' + track.opening)
        return dialogueSubtitles(id, file === 'english' ? 'eng' : track.code)
      },
    })
    await page.locator('#dialogueLanguage').selectOption(language)
    await pick(); await mode('影片字幕')
    assert.deepEqual(calls.downloads.map(d => d.lang), ['japanese', 'traditional', 'english', 'original'])
    assert.equal(await page.locator('#subtitle').innerText(), '開場字幕')
    await page.locator('#bilingual').click()
    assert.equal(await page.locator('#subtitle').innerText(), '開場字幕\n' + track.opening)
    assert.equal(calls.translations.length, 0)
  })
}

test('switching dialogue language keeps the film and playhead and isolates the original-language cache', async t => {
  const { page, calls, pick, mode, status } = await launch(t, {
    languages: ['jpn', 'kor', 'zhs'],
    track: dialogueSubtitles,
  })
  const language = page.locator('#dialogueLanguage')
  await language.selectOption('ja'); await pick(); await mode('影片字幕')
  await page.locator('#bilingual').click()
  await seekFromPhone(page, '40:00'); await page.locator('#pausePlayback').click()
  const frozen = await status()
  assert.match(frozen, /暂停中 40:00/)
  for (const lang of ['ko', 'ja']) {
    await language.selectOption(lang)
    await page.waitForFunction(line => document.querySelector('#subtitle').textContent.includes(line), dialogueTracks[lang].line, { timeout: 2500 })
    assert.equal(await status(), frozen)
    assert.equal(await page.locator('#pausePlayback').innerText(), '恢复播放')
  }
  await page.locator('#pausePlayback').click()
  await language.selectOption('ko')
  await page.waitForFunction(line => document.querySelector('#subtitle').textContent.includes(line), dialogueTracks.ko.line)
  await page.clock.fastForward(2600)
  assert.match(await status(), /^播放中 40:0[23]$/)
  assert.equal(calls.downloads.filter(d => d.lang === 'jpn').length, 1)
  assert.equal(calls.downloads.filter(d => d.lang === 'kor').length, 1)
  assert.equal(await page.locator('#movieSearch').inputValue(), 'One Film (1995)')
  assert.equal(calls.stt.length + calls.translations.length, 0)
})

test('a missing Korean original still plays Chinese without using an unrelated English track for calibration', async t => {
  const { page, calls, pick, mode } = await launch(t)
  await page.locator('#dialogueLanguage').selectOption('ko')
  await pick(); await mode('影片字幕')
  assert.equal(await page.locator('#subtitle').innerText(), '片头tt0000101')
  assert.ok(await page.locator('#correct').isDisabled())
  assert.ok(await page.locator('#bilingual').isDisabled())
  assert.deepEqual(calls.downloads.map(d => d.lang), ['zhs'])
  assert.ok(calls.rest.some(r => r.params.imdb_id === '101' && r.params.languages === 'ko'))
  assert.equal(calls.stt.length + calls.translations.length, 0)
})

test('a Korean theatrical cut with only English translates the complete same-cut file once and replays offline', async t => {
  const { page, calls, opts, pick, mode, mic } = await launch(t, {
    releases: id => cutFiles(id, ['extended-zhs', 'extended-kor', 'director-eng', 'theatrical-eng']),
    track: cutSubtitles,
  })
  const selectVersion = async () => {
    await page.locator('#dialogueLanguage').selectOption('ko')
    await page.locator('#filmEdition').selectOption('theatrical')
    await pick()
    await mode('影片字幕')
  }
  await selectVersion()
  assert.deepEqual(calls.downloads.map(d => d.lang), ['theatrical-eng'])
  assert.equal(calls.translations.length, 1)
  assert.deepEqual(calls.translations[0].cues, [
    { start: 0, end: 600000, text: 'Theatrical Cut opening' },
    { start: 2400000, end: 2430000, text: cue },
  ])
  assert.ok(await page.locator('#correct').isDisabled())
  assert.equal(await mic(), false)
  assert.deepEqual(calls.stt, [])
  const initialRequests = { catalog: calls.addons.length, rest: calls.rest.length }
  opts.releases = () => []
  opts.restStatus = 503
  await page.reload()
  await selectVersion()
  await seekFromPhone(page, '40:01')
  await waitForSubtitle(page, '整轨译文2')
  assert.deepEqual({ catalog: calls.addons.length, rest: calls.rest.length }, initialRequests)
  assert.equal(calls.downloads.length, 1)
  assert.equal(calls.translations.length, 1)
  assert.ok(await page.locator('#correct').isDisabled())
})

test('switching from Japanese to Korean cancels a pending Japanese correction before it moves the playhead', async t => {
  const started = gate(), release = gate()
  const { page, calls, pick, mode, speak, status } = await launch(t, {
    languages: ['jpn', 'kor', 'zhs'], track: dialogueSubtitles,
    recognize: async attempt => {
      if (attempt === 1) { started.release(); await release.promise; return dialogueTracks.ja.line }
      return dialogueTracks.ko.line
    },
  })
  const language = page.locator('#dialogueLanguage')
  await language.selectOption('ja'); await pick(); await mode('影片字幕')
  await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
  await started.promise
  await language.selectOption('ko')
  await page.waitForFunction(() => !document.querySelector('#correct').disabled)
  release.release()
  await page.clock.runFor(250)
  assert.match(await status(), /^播放中 00:0[34]$/)
  assert.equal(await page.locator('#subtitle').innerText(), '第二句tt0000101')
  await page.locator('#bilingual').click()
  await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
  await page.getByText('校正完成', { exact: true }).waitFor()
  assert.equal(await page.locator('#subtitle').innerText(), '蓝色行李箱tt0000101\n' + dialogueTracks.ko.line)
  assert.deepEqual(calls.stt.map(s => s.language), ['ja', 'ko'])
})

test('a legacy Korean cache entry with English source text keeps Chinese captions and repairs calibration on reselect', async t => {
  const { page, calls, pick, mode, opts } = await launch(t, { languages: ['kor', 'zhs'], track: dialogueSubtitles })
  await page.locator('#dialogueLanguage').selectOption('ko')
  await pick(); await mode('影片字幕')
  await page.evaluate(async () => {
    const { cacheKey } = await import('/src/cache.ts')
    const key = cacheKey('tt0000101', 'zh', 'ko')
    const cached = JSON.parse(localStorage.getItem(key))
    cached.matchLines.forEach(line => { line.text = 'This was incorrectly labeled as Korean.' })
    localStorage.setItem(key, JSON.stringify(cached))
  })
  opts.languages = []
  await page.reload(); await page.locator('#dialogueLanguage').selectOption('ko')
  await pick(); await mode('影片字幕')
  assert.equal(await page.locator('#subtitle').innerText(), '片头tt0000101')
  assert.ok(await page.locator('#correct').isDisabled())
  opts.languages = ['kor', 'zhs']
  await page.reload(); await page.locator('#dialogueLanguage').selectOption('ko')
  await pick(); await mode('影片字幕')
  assert.ok(await page.locator('#correct').isEnabled())
  assert.equal(calls.downloads.filter(file => file.lang === 'kor').length, 2)
})

test('a REST-only Japanese original ranks the matching Chinese edition before an incompatible popular one', async t => {
  const { page, calls, pick, mode } = await launch(t, {
    languages: [],
    track: dialogueSubtitles,
    rest(url, req) {
      if (url.pathname.endsWith('/download')) {
        const id = req.postDataJSON().file_id
        return { link: 'https://subs5.strem.io/tt0000101/' + (id === 301 ? 'jpn' : 'zhs') }
      }
      const candidate = (language, fps, id) => ({ attributes: { language, fps,
        feature_details: { imdb_id: 101 }, files: [{ file_id: id }] } })
      return { data: url.searchParams.get('languages') === 'ja'
        ? [candidate('ja', 23.976, 301)]
        : [candidate('zh-CN', 29.97, 101), candidate('zh-CN', 23.976, 102)] }
    },
  })
  await page.locator('#dialogueLanguage').selectOption('ja')
  await pick(); await mode('影片字幕')
  assert.deepEqual(calls.rest.filter(r => r.body).map(r => r.body.file_id), [102, 301])
  assert.ok(await page.locator('#correct').isEnabled())
})

test('a second selection supersedes an in-flight first download', async t => {
  const slow = gate(), started = gate()
  const { page, mode, pick } = await launch(t, { beforeAddon: async id => { if (id === films[0].id) { started.release(); await slow.promise } } })
  await pick('1995'); await started.promise
  await pick('2015', 'Film'); await mode('影片字幕')
  slow.release(); await sleep(150)
  assert.match(await page.locator('#selectedMovie').innerText(), /One Film \(2015\)/)
})

test('typing or clearing a new search keeps the selected film until a candidate is tapped', async t => {
  const { page, calls, mode, pick, search } = await launch(t)
  await pick('1995'); await mode('影片字幕')
  await search('Another')
  assert.match(await page.locator('#selectedMovie').innerText(), /One Film \(1995\)/)
  await page.getByLabel('搜索片名').fill('')
  await page.clock.fastForward(2200)
  assert.match(await page.locator('#selectedMovie').innerText(), /One Film \(1995\)/)
  assert.equal(await page.locator('#subtitle').innerText(), '第二句tt0000101')
  assert.deepEqual(calls.addons, ['tt0000101'])
  await pick('2015'); await mode('影片字幕')
  assert.match(await page.locator('#selectedMovie').innerText(), /One Film \(2015\)/)
})

test('search reports empty results and service errors and recovers on new input', async t => {
  const { page, opts, search } = await launch(t, { catalog: () => [] })
  await page.getByLabel('搜索片名').fill('missing')
  await page.getByText('没有找到匹配的电影').waitFor()
  opts.catalogError = true; opts.restStatus = 503
  await page.getByLabel('搜索片名').fill('network')
  await page.getByText('搜索暂时不可用，请稍后重试').waitFor()
  opts.catalogError = false; opts.catalog = () => films
  await search(); assert.equal(await page.locator('.movie-result').count(), 2)
})

for (const [name, options] of [
  ['missing target language', { languages: ['eng'] }],
  ['wrong-language target', { track: (id, lang) => subtitles(id, lang === 'zhs' ? 'eng' : lang) }],
  ['malformed Chinese subtitle file', { track: (id, lang) => lang === 'zhs' ? 'no time codes in this file' : subtitles(id, lang) }],
  ['subtitle quota exhausted', { languages: ['eng'], restStatus: 429 }],
  ['subtitle authorization denied', { languages: ['eng'], restStatus: 401 }],
]) {
  test(name + ' uses one whole English file translation and keeps the microphone off', async t => {
    const { page, calls, mode, pick, mic, status, speak } = await launch(t, options)
    await pick(); await mode('影片字幕')
    assert.equal(await status(), '翻译完成'); assert.equal(await mic(), false)
    await speak(); await page.locator('#subtitle').getByText('整轨译文1').waitFor()
    assert.equal(calls.translations.length, 1); assert.equal(calls.translations[0].cues.length, 4)
    assert.equal(calls.stt.length, 0)
    assert.equal(calls.quotes.length, 0)
  })
}

test('a late full-file translation cannot overwrite a newer movie', async t => {
  const slow = gate(), started = gate()
  const { page, opts, mode, pick } = await launch(t, {
    languages: ['eng'], translate: async cues => { started.release(); await slow.promise; return cues.map(() => '过时译文') },
  })
  await pick(); await mode('翻译中'); await started.promise
  opts.languages = ['eng', 'zhs']
  await pick('2015', 'Other'); await mode('影片字幕')
  slow.release(); await sleep(150)
  assert.doesNotMatch(await page.locator('#subtitle').innerText(), /过时译文/)
})

test('the header counts each film second even with unchanged subtitles, freezes on pause, and restarts from zero', async t => {
  const { page, mode, pick, mic, status } = await launch(t)
  const control = page.locator('#pausePlayback')
  const label = page.locator('#status [role=status]')
  assert.equal(await control.count(), 1)
  assert.ok(await control.isDisabled())
  await pick(); await mode('影片字幕')
  assert.equal(await control.innerText(), '暂停播放')
  assert.equal(await status(), '播放中 00:00')
  await page.clock.fastForward(1200)
  assert.equal(await status(), '播放中 00:01')
  const line = await page.locator('#subtitle').innerText()
  await page.clock.fastForward(1000)
  assert.equal(await status(), '播放中 00:02')
  assert.equal(await page.locator('#subtitle').innerText(), line)
  const tap = () => page.evaluate(() => window.testGlasses.emit({ textEvent: {} }))
  await control.click(); await page.clock.runFor(160)
  assert.equal(await control.innerText(), '恢复播放')
  assert.equal(await label.textContent(), '⏸暂停中')
  assert.deepEqual(await readGlasses(page), [line, 'Ⅱ暂停中'])
  const frozen = await status()
  assert.equal(frozen, '⏸暂停中 00:02')
  await page.clock.fastForward(10000)
  assert.equal(await status(), frozen)
  assert.deepEqual(await readGlasses(page), [line, 'Ⅱ暂停中'])

  await control.click(); await page.clock.runFor(160)
  assert.equal(await control.innerText(), '暂停播放')
  assert.equal(await label.textContent(), '已恢复播放')
  assert.deepEqual(await readGlasses(page), [line, '已恢复播放'])
  await page.clock.fastForward(3000); await page.clock.runFor(200)
  assert.match(await status(), /^播放中 00:0[56]$/)
  assert.deepEqual(await readGlasses(page), [line, ''])

  await tap(); await page.clock.runFor(160)
  assert.equal(await control.innerText(), '恢复播放')
  assert.equal(await label.textContent(), '⏸暂停中')
  assert.deepEqual(await readGlasses(page), [line, 'Ⅱ暂停中'])
  await tap(); await page.clock.runFor(160)
  assert.equal(await control.innerText(), '暂停播放')
  assert.equal(await label.textContent(), '已恢复播放')
  assert.deepEqual(await readGlasses(page), [line, '已恢复播放'])
  await page.clock.fastForward(2500000)
  await page.getByText(/字幕已播完/).waitFor()
  await page.clock.fastForward(250)
  assert.equal(await mic(), false)
  assert.equal(await page.locator('#movieSearch').inputValue(), 'One Film (1995)')
  const frames = await page.evaluate(() => window.testGlasses.frames.length)
  await page.clock.fastForward(120000)
  assert.equal(await page.evaluate(() => window.testGlasses.frames.length), frames)
  assert.equal(await page.evaluate(() => window.testGlasses.micRequests.some(Boolean)), false)
  assert.match(await status(), /^字幕已播完/)
  assert.equal(await control.innerText(), '重新播放')
  await tap(); await page.clock.fastForward(250)
  assert.equal(await status(), '播放中 00:00')
  assert.match(await page.locator('#subtitle').innerText(), /片头/)
  assert.equal(await page.locator('#movieSearch').inputValue(), 'One Film (1995)')
})

async function seekFromPhone(page, timecode) {
  await page.locator('#timecode').fill(timecode)
  await page.locator('#seekPlayback').click()
  await page.clock.runFor(180)
}

// Drive Chromium's native touch scrolling, including gesture hit testing and
// default browser behavior. Dispatching DOM TouchEvents does not scroll a page.
async function swipePhone(session, x, startY, endY) {
  const points = y => [{ x, y, id: 1, radiusX: 4, radiusY: 4 }]
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(startY) })
  for (let i = 1; i <= 8; i++) {
    await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(startY + (endY - startY) * i / 8) })
    await sleep(16)
  }
  // Release a stationary finger so each assertion measures the drag without a fling.
  await sleep(120)
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

for (const fixedRoot of [false, true]) {
  test('phone touch gestures reach both ends of the page ' + (fixedRoot ? 'with a fixed host viewport' : 'in a normal viewport'), async t => {
    const { page, pick, mode } = await launch(t, { touchPhone: true,
      track: (_id, lang) => Array.from({ length: 12 }, (_, i) => [
        i + 1, `00:00:${String(i).padStart(2, '0')},000 --> 00:00:${String(i + 1).padStart(2, '0')},000`,
        lang === 'zhs' ? '电影里的第' + i + '句对白' : 'Line number ' + i + ' in the film',
      ].join('\n')).join('\n\n'),
    })
    if (fixedRoot) await page.addStyleTag({ content: 'html,body {height:100%; overflow:hidden !important}' })
    await pick(); await mode('影片字幕')
    await page.clock.runFor(9000)
    assert.ok(await page.locator('#history .history-row').count() >= 7)
    const session = await page.context().newCDPSession(page)
    const topOf = selector => page.locator(selector).evaluate(el => el.getBoundingClientRect().top)
    const topAtStart = await topOf('h1')
    await swipePhone(session, 9, 480, 255)
    assert.ok(await topOf('h1') < topAtStart - 90, 'Dragging in the margin must move the page')

    // Start a second scroll on the subtitle text itself.
    const text = await page.locator('#subtitle').boundingBox()
    const y = text.y + text.height / 2
    assert.ok(y > 160 && y < 610)
    const beforeSubtitleSwipe = await topOf('footer')
    await swipePhone(session, 180, y, y - 150)
    assert.ok(await topOf('footer') < beforeSubtitleSwipe - 55, 'The subtitle must allow a page drag')

    for (let i = 0; i < 8 && await topOf('footer') > 540; i++) await swipePhone(session, 9, 510, 130)
    const footer = await page.locator('footer').boundingBox()
    assert.ok(footer.y > 0 && footer.y + footer.height <= 621, 'The footer and playback controls must be reachable')
    const bilingual = page.locator('#bilingual')
    assert.equal(await bilingual.getAttribute('aria-pressed'), 'false')
    const button = await bilingual.boundingBox()
    const buttonX = button.x + button.width / 2, buttonY = button.y + button.height / 2
    await page.touchscreen.tap(buttonX, buttonY)
    assert.equal(await bilingual.getAttribute('aria-pressed'), 'true', 'Tapping a scrolled-to control still activates it')
    await swipePhone(session, buttonX, buttonY, buttonY + 120)
    assert.ok(await topOf('footer') > footer.y + 40, 'A drag beginning on the button must scroll')
    assert.equal(await bilingual.getAttribute('aria-pressed'), 'true', 'Dragging across a button must not activate it')
    await swipePhone(session, 9, 510, 130)

    const historyStart = await page.evaluate(() => {
      for (let y = 120; y <= 360; y += 20) {
        if (document.elementFromPoint(170, y)?.closest('#history')) return y
      }
      return null
    })
    assert.notEqual(historyStart, null, 'Start the return drag on actual history content')
    await swipePhone(session, 170, historyStart, historyStart + 170)
    assert.ok(await topOf('footer') > footer.y + 70, 'History rows must allow a return drag on the page')
    for (let i = 0; i < 8 && await topOf('h1') < topAtStart - 2; i++) await swipePhone(session, 9, 105, 510)
    assert.ok(Math.abs(await topOf('h1') - topAtStart) < 3, 'The timecode form must remain reachable at the top')
  })
}

test('mobile timecode comes first and focused controls remain visible as the keyboard shrinks the viewport', async t => {
  const { page, pick, mode, status } = await launch(t, { settings: 'VITE_BETA_ACCESS=1\n', touchPhone: true })
  await page.setViewportSize({ width: 320, height: 640 })
  await page.locator('.beta-access form').waitFor()
  const position = selector => page.locator(selector).evaluate(el => el.getBoundingClientRect().top)
  const seekTop = await position('#seekForm')
  const otherAreas = await Promise.all(['.beta-access', '#movieSearch', '#subtitle', '#history', '#pausePlayback'].map(position))
  await pick(); await mode('影片字幕')
  await page.locator('#app').evaluate(view => view.scrollTo(0, view.scrollHeight))
  await page.locator('#timecode').click()
  // An Android WebView can resize the whole layout when the keyboard opens.
  await page.setViewportSize({ width: 320, height: 260 })
  const visibleControls = (focused, ids) => page.waitForFunction(({ focused, ids }) => {
    if (document.activeElement.id !== focused) return false
    const view = window.visualViewport
    return ids.every(id => {
      const box = document.getElementById(id).getBoundingClientRect()
      return box.width > 0 && box.height > 0 && box.left >= view.offsetLeft &&
        box.right <= view.offsetLeft + view.width && box.top >= view.offsetTop &&
        box.bottom <= view.offsetTop + view.height
    })
  }, { focused, ids }, { timeout: 2000 })
  await visibleControls('timecode', ['timecode', 'seekPlayback'])
  await page.locator('#timecode').fill('40:00')
  await page.locator('#timecode').press('Enter')
  assert.equal(await status(), '播放中 40:00')

  // Some WebViews keep the layout height and shrink only the visual viewport.
  await page.setViewportSize({ width: 320, height: 640 })
  await page.locator('#movieSearch').click()
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 240 })
    window.visualViewport.dispatchEvent(new Event('resize'))
  })
  await visibleControls('movieSearch', ['movieSearch'])
  const beforeDrag = await position('#movieSearch')
  const session = await page.context().newCDPSession(page)
  await swipePhone(session, 10, 205, 45)
  assert.ok(await position('#movieSearch') < beforeDrag - 60, 'A focused field must not pin the page during a deliberate swipe')
  assert.equal(await page.locator('#movieSearch').evaluate(el => el === document.activeElement), true)
  assert.ok(otherAreas.every(top => top > seekTop), 'Timecode should be the first control area')
})

test('phone timecode seeks the current film from playing, paused, and ended and keeps playing', async t => {
  const { page, pick, mode, status, mic, calls } = await launch(t)
  const pause = page.locator('#pausePlayback')
  assert.equal(await page.locator('#seekPlayback').count(), 1)
  assert.ok(await page.locator('#seekPlayback').isDisabled())
  await pick(); await mode('影片字幕')
  for (const [state, timecode, timestamp, after, caption] of [
    ['playing', '40:00', '40:00', '40:01', '蓝色行李箱tt0000101'],
    ['paused', '00:00:02', '00:02', '00:03', '第二句tt0000101'],
    ['ended', '00:40:06', '40:06', '40:07', '下一句tt0000101'],
  ]) {
    if (state === 'paused') {
      await pause.click()
      assert.equal(await pause.innerText(), '恢复播放')
    }
    if (state === 'ended') {
      await page.clock.fastForward(2500000)
      assert.match(await status(), /^字幕已播完/)
    }
    await seekFromPhone(page, timecode)
    assert.equal(await pause.innerText(), '暂停播放')
    assert.equal(await status(), '播放中 ' + timestamp)
    assert.equal(await page.locator('#subtitle').innerText(), caption)
    assert.deepEqual(await readGlasses(page), [caption, ''])
    await page.clock.fastForward(1000)
    assert.equal(await status(), '播放中 ' + after)
  }
  await seekFromPhone(page, '1:20:30')
  assert.equal(await status(), '播放中 1:20:30')
  assert.equal((await readGlasses(page))[0].trim(), '')
  await page.clock.fastForward(35000)
  assert.equal(await status(), '播放中 1:21:05')
  assert.equal(await pause.innerText(), '暂停播放')
  assert.equal(await mic(), false)
  assert.deepEqual(calls.stt, [])
  assert.equal(calls.addons.length, 1)
})

test('incorrect timecodes retain the paused cue, frozen clock and selection, and a corrected input plays', async t => {
  const { page, pick, mode, status } = await launch(t)
  await pick(); await mode('影片字幕')
  await page.clock.fastForward(2200)
  await page.locator('#pausePlayback').click(); await page.clock.runFor(150)
  const frozen = await status()
  const previous = await readGlasses(page)
  for (const timecode of ['01:99', '1:xy:00']) {
    await seekFromPhone(page, timecode)
    assert.equal(await page.locator('#pausePlayback').innerText(), '恢复播放')
    assert.deepEqual(await readGlasses(page), previous)
    assert.equal(await status(), frozen)
    assert.ok(await page.locator('#seekError').isVisible())
    assert.ok((await page.locator('#seekError').innerText()).trim())
  }
  await seekFromPhone(page, '00:40:00')
  assert.equal(await page.locator('#pausePlayback').innerText(), '暂停播放')
  assert.ok(await page.locator('#seekError').isHidden())
  assert.equal(await status(), '播放中 40:00')
  assert.deepEqual(await readGlasses(page), ['蓝色行李箱tt0000101', ''])
  assert.equal(await page.locator('#movieSearch').inputValue(), 'One Film (1995)')
})

test('a late microphone correction cannot override an explicit timecode seek', async t => {
  const started = gate(), release = gate()
  t.after(() => release.release())
  const { page, pick, mode, status, speak, mic } = await launch(t, {
    recognize: async () => { started.release(); await release.promise; return cue },
  })
  await pick(); await mode('影片字幕')
  await page.locator('#correct').click(); await speak()
  await page.clock.fastForward(3400); await started.promise
  await seekFromPhone(page, '00:06')
  assert.equal(await status(), '播放中 00:06')
  release.release()
  await sleep(100); await page.clock.fastForward(1000)
  assert.equal(await status(), '播放中 00:07')
  assert.deepEqual(await readGlasses(page), ['第二句tt0000101', ''])
  assert.equal(await mic(), false)
})

test('manual correction finds a distinctive spoken line forty minutes from the initial clock', async t => {
  const { page, calls, mode, pick, speak, mic, status } = await launch(t)
  await pick(); await mode('影片字幕')
  await page.locator('#correct').click(); assert.equal(await mic(), true)
  await speak(); await page.clock.fastForward(3400)
  await page.getByText('校正完成', { exact: true }).waitFor()
  assert.equal(await status(), '校正完成')
  assert.match(await page.locator('#source').innerText(), /\[40:0[0-4]\]/)
  assert.equal(await page.locator('#subtitle').innerText(), '蓝色行李箱tt0000101')
  assert.equal(await mic(), false)
  assert.deepEqual(calls.stt.map(({ magic, rate, channels }) => [magic, rate, channels]), [['RIFF', 16000, 1]])
  assert.equal(await page.evaluate(() => window.testGlasses.micRequests.filter(Boolean).length), 1)
  await page.clock.fastForward(2100)
  const corrected = await status()
  assert.match(corrected, /^播放中 40:0\d$/)
  await page.clock.fastForward(1000)
  assert.equal(await status(), '播放中 40:' + String(Number(corrected.slice(-2)) + 1).padStart(2, '0'))
})

// The firmware positions centered rows using leading nonbreaking spaces.
function captionText(content) {
  return content.replace(/^\u00a0+/gm, '')
}

async function readGlasses(page) {
  const [caption, notice] = await page.evaluate(() => {
    const { subtitle, calibration } = window.testGlasses.containers
    return [subtitle.content, calibration.content.trim()]
  })
  return [captionText(caption), notice]
}

async function sendPcmFrames(page, count, amplitude) {
  for (let i = 0; i < count; i++) {
    await page.clock.fastForward(100)
    await page.evaluate(level => window.testGlasses.audio(1, 0, level), amplitude)
  }
}

test('a late, quiet line keeps its opening and uses the first spoken frame for the film clock', async t => {
  let uploaded
  const { page, mode, pick, mic, calls, status } = await launch(t, {
    recognize: (_, wav) => { uploaded = wav; return cue },
  })
  await pick(); await mode('影片字幕')
  const meter = page.getByRole('meter', { name: '麦克风输入电平', includeHidden: true })
  assert.ok(await meter.isHidden())
  await page.locator('#correct').click()
  await page.clock.fastForward(2500)
  await sendPcmFrames(page, 1, 1600)
  assert.ok(await meter.isVisible())
  assert.ok(await meter.evaluate(el => el.value > 0))
  await sendPcmFrames(page, 6, 0)
  assert.equal(await meter.evaluate(el => el.value), 0)
  await page.clock.fastForward(2500)
  assert.equal(await mic(), true)
  assert.equal(await status(), '采样中')
  assert.equal(calls.stt.length, 0)

  const firstSpeech = await page.evaluate(() => performance.now())
  await sendPcmFrames(page, 12, 100)
  await sendPcmFrames(page, 6, 0)
  assert.equal(await mic(), true, 'A short pause should leave the current sentence open')
  await sendPcmFrames(page, 12, 160)
  await sendPcmFrames(page, 11, 0)
  await page.getByText('校正完成', { exact: true }).waitFor()
  assert.equal(await mic(), false)
  assert.ok(await meter.isHidden())
  assert.equal(calls.stt.length, 1)
  const amplitudes = []
  for (let i = 44; i + 1 < uploaded.length; i += 3200) amplitudes.push(Math.abs(uploaded.readInt16LE(i)))
  const voicedLevels = amplitudes.filter(level => level > 0)
  const gain = voicedLevels[0] / 100
  assert.ok(gain > 1, 'A quiet recording should reach the recognizer at a higher level')
  const expectedLevels = [...Array(12).fill(100), ...Array(12).fill(160)]
  assert.equal(voicedLevels.length, expectedLevels.length, 'Only the two spoken segments should be present')
  for (let i = 0; i < expectedLevels.length; i++) {
    assert.ok(Math.abs(voicedLevels[i] - expectedLevels[i] * gain) <= 2, 'Preserve the speech envelope and drop the earlier bump')
  }
  assert.ok((uploaded.length - 44) / 32000 < 4.6, 'Seconds of leading silence should not be uploaded')

  await page.clock.fastForward(2200)
  const now = await page.evaluate(() => performance.now())
  const current = /^播放中 40:(\d{2})$/.exec(await status())
  assert.ok(current, 'The successful calibration should resume at the spoken cue')
  assert.ok(Math.abs(Number(current[1]) * 1000 - (now - firstSpeech)) < 1200)
})

test('isolated noise, a DC offset and a brief sound do not qualify as a finished sentence', async t => {
  const { page, mode, pick, mic, calls } = await launch(t)
  await pick(); await mode('影片字幕'); await page.locator('#correct').click()
  await sendPcmFrames(page, 1, 900)
  await sendPcmFrames(page, 15, 0)
  await page.evaluate(() => {
    const pcm = new Uint8Array(new Int16Array(1600).fill(700).buffer)
    for (let i = 0; i < 20; i++) window.testGlasses.emit({ audioEvent: { audioPcm: pcm } })
  })
  await page.clock.fastForward(3200)
  assert.equal(await mic(), true)
  assert.equal(calls.stt.length, 0)
  await sendPcmFrames(page, 3, 800)
  await sendPcmFrames(page, 28, 0)
  assert.equal(await mic(), true, '300 ms of signal cannot finish the recording at its first quiet gap')
  assert.equal(calls.stt.length, 0)
})

test('the first recognized word anchors the film when background sound starts two seconds earlier', async t => {
  const { page, mode, pick, opts } = await launch(t)
  const positions = []
  for (const hasWordTime of [false, true]) {
    opts.words = hasWordTime ? [{ word: 'we', start: 2, end: 2.2 }] : undefined
    await pick(hasWordTime ? '2015' : '1995'); await mode('影片字幕')
    await page.locator('#correct').click()
    await sendPcmFrames(page, 20, 120)
    await sendPcmFrames(page, 8, 1500)
    await sendPcmFrames(page, 11, 0)
    await page.getByText('校正完成', { exact: true }).waitFor()
    const current = /^\[40:(\d{2})\]/.exec(await page.locator('#source').innerText())
    assert.ok(current)
    positions.push(Number(current[1]))
  }
  assert.equal(positions[0] - positions[1], 2)
})

test('without microphone packets the full listening window ends with a device-specific message', async t => {
  const { page, mode, pick, mic, calls, status } = await launch(t)
  await pick(); await mode('影片字幕'); await page.locator('#correct').click()
  await page.clock.fastForward(11500)
  assert.equal(await mic(), true)
  assert.equal(await status(), '采样中')
  await page.clock.fastForward(550)
  await page.getByText('未收到麦克风音频', { exact: true }).waitFor()
  assert.equal((await readGlasses(page))[1], '未收到麦克风音频')
  assert.equal(await mic(), false)
  assert.equal(calls.stt.length, 0)
  await page.clock.fastForward(2200)
  assert.match(await status(), /^播放中 00:14$/)
})

for (const scenario of [
  { name: 'quiet but recognizable speech', quiet: true, transcript: cue, confidence: 0.98,
    feedback: '校正完成' },
  { name: 'a quiet sample with no transcript', quiet: true, transcript: '', confidence: 0,
    feedback: '请放大音量再试' },
  { name: 'an unreliable unrelated transcript from a quiet sample', quiet: true, transcript: 'It sounded like the ocean', confidence: 0.18,
    feedback: '请放大音量再试' },
  { name: 'an unmatched transcript from a quiet sample even when the recognizer is confident', quiet: true, transcript: 'It sounded like the ocean', confidence: 0.96,
    feedback: '请放大音量再试' },
  { name: 'normal input with no transcript', quiet: false, transcript: '', confidence: 0,
    feedback: '未听清对白' },
  { name: 'normal input with a low-confidence guess that happens to match', quiet: false, transcript: cue, confidence: 0.18,
    feedback: '未听清对白' },
]) {
  test('phone and glasses distinguish ' + scenario.name, async t => {
    const { page, mode, pick, calls, mic, status } = await launch(t, scenario)
    await pick(); await mode('影片字幕'); await page.locator('#correct').click()
    await page.evaluate(quiet => {
      // Each 100 ms packet has a different syllable level. Even the loudest
      // quiet syllable is below the old gate of 64 signed PCM units.
      const syllables = [12, 20, 38, 20, 12, 38, 18, 32, 54, 32, 18, 54]
      const device = window.testGlasses
      device.audio(0, 3)
      for (let i = 0; i < 24; i++) device.audio(1, 0, syllables[i % syllables.length] * (quiet ? 1 : 75))
      device.audio(0, 12)
    }, scenario.quiet)
    await page.locator('#status').getByText(scenario.feedback, { exact: true }).waitFor({ timeout: 3000 })
    assert.equal(calls.stt.length, 1)
    assert.equal(await mic(), false)
    const notice = (await readGlasses(page))[1]
    if (scenario.feedback === '未听清对白') assert.match(notice, /^(未听清对白|没有听到清晰对白)$/)
    else assert.equal(notice, scenario.feedback)
    await page.clock.fastForward(2300)
    assert.match(await status(), scenario.feedback === '校正完成' ? /^播放中 40:/ : /^播放中 00:0/)
  })
}

test('continuous voiced PCM is capped and transcribed only once', async t => {
  const { page, mode, pick, mic, calls } = await launch(t)
  await pick(); await mode('影片字幕'); await page.locator('#correct').click()
  await sendPcmFrames(page, 66, 650)
  assert.equal(await mic(), true)
  assert.equal(calls.stt.length, 0)
  await sendPcmFrames(page, 17, 650)
  await page.waitForFunction(() => !document.querySelector('#correct').disabled)
  assert.equal(await mic(), false)
  assert.equal(calls.stt.length, 1)
  assert.ok(calls.stt[0].bytes <= 44 + 8.4 * 32000)
  await page.clock.fastForward(21000)
  assert.equal(calls.stt.length, 1)
})

test('a stream that stops after a late onset cannot keep the microphone open past 20 seconds', async t => {
  const { page, mode, pick, mic, calls } = await launch(t)
  await pick(); await mode('影片字幕'); await page.locator('#correct').click()
  await page.clock.fastForward(11000)
  await sendPcmFrames(page, 9, 750)
  await page.clock.fastForward(600)
  assert.equal(await mic(), true)
  await page.clock.fastForward(7600)
  await page.waitForFunction(() => !document.querySelector('#correct').disabled)
  assert.equal(await mic(), false)
  assert.ok(calls.stt.length <= 1)
})

for (const bilingual of [false, true]) {
  test('calibration has a separate status line while ' + (bilingual ? 'bilingual' : 'single-language') + ' subtitles play and jump to the matched cue', async t => {
    const started = gate(), release = gate()
    const dialogue = 'The ferry landed'
    const cues = [
      ['00:00:00,000 --> 00:00:01,300', '开场', 'Opening line'],
      ['00:00:01,300 --> 00:00:03,800', '采样时的下一句', 'Second line'],
      ['00:00:03,800 --> 00:00:15,000', '等待识别时的台词', 'Third line'],
      ['00:40:00,000 --> 00:40:15,000', '船靠岸了', dialogue],
    ]
    const caption = i => bilingual ? cues[i].slice(1).join('\n') : cues[i][1]
    const { page, mode, pick, speak, mic } = await launch(t, {
      track: (_, lang) => cues.map(([timing, zh, en], i) => [i + 1, timing, lang === 'zhs' ? zh : en].join('\n')).join('\n\n'),
      recognize: async () => { started.release(); await release.promise; return dialogue },
    })
    await pick(); await mode('影片字幕')
    if (bilingual) await page.locator('#bilingual').click()
    await page.clock.runFor(200)
    assert.deepEqual(await readGlasses(page), [caption(0), ''])
    await page.locator('#correct').click(); await speak()
    await page.clock.runFor(200)
    assert.equal(await page.locator('#status').innerText(), '采样中')
    assert.deepEqual(await readGlasses(page), [caption(0), '采样中'])
    await page.clock.fastForward(1350); await page.clock.runFor(200)
    assert.deepEqual(await readGlasses(page), [caption(1), '采样中'])
    await page.clock.fastForward(1700); await started.promise
    assert.equal(await mic(), false)
    assert.equal(await page.locator('#status').innerText(), '校正字幕中')
    assert.deepEqual(await readGlasses(page), [caption(1), '采样完成校正字幕中'])
    await page.clock.fastForward(1300); await page.clock.runFor(240)
    assert.deepEqual(await readGlasses(page), [caption(2), '采样完成校正字幕中'])
    release.release()
    await page.getByText('校正完成', { exact: true }).waitFor()
    await page.clock.runFor(200)
    assert.deepEqual(await readGlasses(page), [caption(3), '校正完成'])
    await page.clock.runFor(950)
    assert.deepEqual(await readGlasses(page), [caption(3), ''])
    const frames = await page.evaluate(() => window.testGlasses.frames)
    const notices = frames.filter(frame => frame.containerName === 'calibration')
    assert.deepEqual(notices.map(frame => frame.content.trim()), ['', '采样中', '采样完成校正字幕中', '校正完成', ''])
    const heldMs = notices.at(-1).time - notices.at(-2).time
    assert.ok(heldMs >= 1000 && heldMs <= 1200, 'Glasses held 校正完成 for ' + heldMs + ' ms')
    const success = frames.indexOf(notices.at(-2))
    assert.equal(captionText(frames.slice(0, success).filter(frame => frame.containerName === 'subtitle').at(-1).content), caption(3))
    const subtitles = frames.filter(frame => frame.containerName === 'subtitle').map(frame => captionText(frame.content))
    assert.ok(notices.filter(frame => frame.content.trim()).every(frame => !subtitles.includes(frame.content)))
  })
}

test('bilingual subtitles follow independent cue boundaries, gaps and paused playback on both displays', async t => {
  const display = '1\n00:00:00,000 --> 00:00:10,000\n一段对白'
  const source = [
    '1\n00:00:00,000 --> 00:00:02,000\nFirst line',
    '2\n00:00:02,000 --> 00:00:05,000\nSecond line',
    '3\n00:00:09,000 --> 00:00:15,000\nLast line',
  ].join('\n\n')
  const { page, mode, pick, calls, mic } = await launch(t, { track: (_, lang) => lang === 'zhs' ? display : source })
  const button = page.locator('#bilingual')
  const frame = async () => (await readGlasses(page))[0]
  const caption = () => page.locator('#subtitle').innerText()
  const tap = () => page.evaluate(() => window.testGlasses.emit({ textEvent: {} }))
  await pick(); await mode('影片字幕')
  assert.equal(await button.getAttribute('aria-pressed'), 'false')
  assert.equal(await caption(), '一段对白')
  await button.click(); await page.clock.runFor(300)
  assert.equal(await button.getAttribute('aria-pressed'), 'true')
  assert.equal(await caption(), '一段对白\nFirst line')
  assert.equal(await frame(), await caption())
  await page.clock.fastForward(2500); await page.clock.runFor(300)
  assert.equal(await frame(), '一段对白\nSecond line')
  await tap(); await page.clock.runFor(200)
  await button.click()
  assert.equal(await caption(), '一段对白')
  await button.click()
  assert.equal(await caption(), '一段对白\nSecond line')
  await page.clock.fastForward(10000)
  assert.equal(await frame(), '一段对白\nSecond line')
  assert.equal((await readGlasses(page))[1], 'Ⅱ暂停中')
  await tap(); await page.clock.runFor(350)
  assert.equal(await frame(), '一段对白\nSecond line')
  await page.clock.fastForward(3000); await page.clock.runFor(350)
  assert.equal(await frame(), '一段对白')
  await page.clock.fastForward(5000); await page.clock.runFor(350)
  assert.equal(await frame(), 'Last line')
  assert.equal(await caption(), 'Last line')
  await button.click(); await page.clock.runFor(200)
  assert.equal(await button.getAttribute('aria-pressed'), 'false')
  assert.equal((await frame()).trim(), '')
  assert.equal(await mic(), false)
  assert.deepEqual(calls.stt, [])
  assert.deepEqual(calls.translations, [])
})

test('a Chinese track with embedded English keeps names and shows the active original exactly once', async t => {
  const chinese = '你见到 Alice Smith 了吗？', english = 'Have you seen Alice?'
  const timeline = '1\n00:00:00,000 --> 00:00:30,000\n'
  const { page, mode, pick } = await launch(t, {
    track: (_, lang) => timeline + (lang === 'zhs' ? chinese + '\n' + english : english),
  })
  await pick(); await mode('影片字幕')
  async function expectBothDisplays(expected) {
    await page.clock.runFor(200)
    const phoneCaption = page.locator('#subtitle')
    assert.equal(await phoneCaption.innerText(), expected)
    assert.equal(await phoneCaption.evaluate(el => getComputedStyle(el).textAlign), 'center')
    assert.equal((await readGlasses(page))[0], expected)
  }
  await expectBothDisplays(chinese)
  await page.locator('#bilingual').click()
  await expectBothDisplays(chinese + '\n' + english)
  await page.locator('#bilingual').click()
  await expectBothDisplays(chinese)
})

test('long bilingual cues keep both languages on the glasses and the complete text on the phone', async t => {
  const chinese = '剧院到了，我们先找自己的座位。'.repeat(12)
  const english = 'We are at the theater and should find our seats. '.repeat(12).trim()
  const { page, mode, pick } = await launch(t, {
    track: (_, lang) => '1\n00:00:00,000 --> 00:00:30,000\n' + (lang === 'zhs' ? chinese : english),
  })
  await pick(); await mode('影片字幕'); await page.locator('#bilingual').click()
  await page.clock.runFor(240)
  const lines = (await readGlasses(page))[0].split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0], /^剧院到了.*…$/)
  assert.match(lines[1], /^We are at the theater.*…$/)
  assert.equal(await page.locator('#subtitle').innerText(), chinese + '\n' + english)
})

async function exerciseMicClose(t, { simulator = false, replies = [], silent = false, stream = false }) {
  const app = await launch(t, { simulator })
  const { page, pick, mode } = app
  await pick(); await mode('影片字幕')
  await page.locator('#correct').click()
  await page.evaluate(({ replies, silent, stream }) => {
    const device = window.testGlasses
    device.closeReplies.push(...replies)
    if (silent) device.audio(0, 8)
    else device.speak()
    if (stream) window.setInterval(() => device.audio(0, 1), 40)
  }, { replies, silent, stream })
  await page.clock.fastForward(silent ? 12000 : 3400)
  await page.clock.runFor(1000)
  await page.waitForFunction(() => !document.querySelector('#correct').disabled)
  const requests = await page.evaluate(() => window.testGlasses.micRequests)
  return { ...app, commands: requests.slice(requests.indexOf(true)) }
}

for (const silent of [false, true]) {
  test('simulator stops streaming but returns false when closing after ' + (silent ? 'silence' : 'speech'), async t => {
    const { calls, mic, status, commands } = await exerciseMicClose(t, {
      simulator: true, silent, stream: true,
    })
    assert.deepEqual(commands, [true, false])
    assert.equal(await mic(), false)
    assert.equal(calls.stt.length, silent ? 0 : 1)
    assert.equal(await status(), silent ? '请放大音量再试' : '校正完成')
  })
}

for (const { name, simulator, reply, stream } of [
  { name: 'simulator keeps sending silent PCM after close', simulator: true, reply: 'refused', stream: true },
  { name: 'device reports close failure without further PCM', simulator: false, reply: 'refused' },
  { name: 'device rejects the close command', simulator: false, reply: 'throw' },
  { name: 'simulator rejects the close command', simulator: true, reply: 'throw' },
]) {
  test('calibration retries close and skips the upload when the ' + name, async t => {
    const { calls, mic, status, commands, page } = await exerciseMicClose(t, {
      simulator, replies: [reply, reply], stream,
    })
    assert.deepEqual(commands, [true, false, false])
    assert.equal(await mic(), true)
    assert.deepEqual(calls.stt, [])
    assert.equal(await status(), '未能确认关麦')
    assert.equal(await page.locator('#movieSearch').inputValue(), 'One Film (1995)')
    const notices = await page.evaluate(() => window.testGlasses.frames
      .filter(frame => frame.containerName === 'calibration' && frame.content.trim())
      .map(frame => frame.content.trim()))
    assert.equal(notices.at(-1), '未能确认关麦')
    const detail = page.locator('#calibrationDetail')
    assert.ok(await detail.isVisible())
    assert.match(await detail.innerText(), /收到.*秒/)
    await page.clock.fastForward(2500)
    assert.match(await status(), /^播放中 00:\d{2}$/)
    assert.match(await detail.innerText(), /收到.*秒/)
  })
}

for (const simulator of [false, true]) {
  test('a confirmed close on retry allows exactly one speech upload on the ' + (simulator ? 'simulator' : 'device'), async t => {
    const { calls, mic, status, commands } = await exerciseMicClose(t, {
      simulator, replies: ['refused'], stream: true,
    })
    assert.deepEqual(commands, [true, false, false])
    assert.equal(await mic(), false)
    assert.equal(calls.stt.length, 1)
    assert.equal(await status(), '校正完成')
  })
}

test('three unmatched corrections keep the selected file and a later matching correction still works', async t => {
  const { page, mode, pick, speak, calls, opts, mic } = await launch(t, {
    transcript: 'Completely unrelated violet umbrellas washing planets', confidence: 0.97,
  })
  await pick(); await mode('影片字幕')
  for (let i = 0; i < 3; i++) {
    await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
    await page.waitForFunction(() => !document.querySelector('#correct').disabled)
    assert.equal(await page.locator('#status').innerText(), '未匹配到字幕')
    assert.equal((await readGlasses(page))[1], '未匹配到字幕')
  }
  await mode('影片字幕')
  assert.equal(await mic(), false)
  assert.equal(await page.locator('#movieSearch').inputValue(), 'One Film (1995)')
  opts.transcript = cue
  await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
  await page.getByText('校正完成', { exact: true }).waitFor()
  assert.equal(await mic(), false)
  assert.equal(calls.stt.length, 4)
  assert.equal(calls.addons.length, 1)
  assert.equal(calls.translations.length, 0)
})

test('a failed file translation keeps the English SRT clock moving without listening again', async t => {
  const { page, calls, mode, pick, mic } = await launch(t, { languages: ['eng'], llmStatus: 401 })
  await pick(); await mode('原文字幕')
  await page.getByText('翻译失败', { exact: true }).waitFor()
  await page.clock.fastForward(2500)
  assert.equal(calls.translations.length, 1); assert.equal(await mic(), false)
  assert.equal(await page.locator('#subtitle').innerText(), 'Our second line')
})

test('an unavailable subtitle file retains the chosen film without recording or translating', async t => {
  const { page, calls, mode, pick, speak, mic } = await launch(t, { languages: [] })
  await pick(); await mode('暂无字幕'); await speak()
  assert.ok(await page.locator('#status').isHidden())
  assert.equal(await page.locator('#movieSearch').inputValue(), 'One Film (1995)')
  assert.ok(await page.locator('#correct').isDisabled())
  assert.equal(await mic(), false); assert.deepEqual(calls.stt, [])
  assert.equal(calls.translations.length, 0)
})

test('English plays during whole-file preparation, switches on the same clock, and reopens from cache', async t => {
  const first = gate(), ready = gate()
  const { page, calls, mode, pick, mic } = await launch(t, {
    languages: ['eng'], translate: async cues => { first.release(); await ready.promise; return cues.map((_, i) => '译文' + i) },
  })
  await pick(); await first.promise; await mode('翻译中'); assert.equal(await mic(), false)
  assert.match(await page.locator('#status').innerText(), /^播放中\s*00:00$/)
  assert.ok(await page.locator('#bilingual').isDisabled())
  await page.clock.fastForward(2300); assert.equal(await page.locator('#subtitle').innerText(), 'Our second line')
  ready.release(); await mode('影片字幕'); assert.equal(await page.locator('#subtitle').innerText(), '译文1')
  await page.locator('#bilingual').click()
  assert.equal(await page.locator('#subtitle').innerText(), '译文1\nOur second line')
  await page.locator('#bilingual').click()
  const { cues } = calls.translations[0]
  assert.deepEqual(cues.map(c => [c.start, c.end]), [[0, 1000], [1000, 15000], [2400000, 2405000], [2405000, 2410000]])
  await page.reload(); await pick(); await mode('影片字幕')
  assert.equal(await page.locator('#subtitle').innerText(), '译文0')
  assert.equal(calls.translations.length, 1)
  assert.deepEqual(calls.addons, ['tt0000101'])
})

// A translation service whose pieces the test sends one at a time.
async function pieces(t) {
  const viewers = []
  const service = createHttpServer((req, res) => {
    req.resume()
    viewers.push({
      send: (first, texts) => res.write(JSON.stringify({ first, texts }) + '\n'),
      finish: () => res.end(JSON.stringify({ done: true }) + '\n'),
      fail: () => res.end(JSON.stringify({ error: 'gemini_unavailable' }) + '\n'),
      drop: () => res.destroy(),
      get left() { return res.destroyed },
    })
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Access-Control-Allow-Origin': '*' })
    res.flushHeaders()
  }).listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => { service.closeAllConnections(); service.close() })
  async function until(n) { while (viewers.length < n) await sleep(5); return viewers[n - 1] }
  return { url: 'http://127.0.0.1:' + service.address().port + '/api/translate-track', viewers, until }
}
const english = i => 'We are on the train at stop ' + i + '.'
const chinese = (first, count) => Array.from({ length: count }, (_, i) => '火车到了第' + (first + i) + '站。')

test('Chinese replaces the original piece by piece while the film time stays in the header', async t => {
  const service = await pieces(t)
  const { page, calls, mode, pick, mic, status } = await launch(t, {
    languages: ['eng'], stream: service.url, track: () => playbackFile('srt', english),
  })
  await pick(); await mode('翻译中')
  const viewer = await service.until(1)
  assert.equal(calls.translations[0].at, 0)
  assert.match(await status(), /^播放中 00:0\d$/)
  assert.equal(await page.locator('#subtitle').innerText(), english(0))
  assert.ok(await page.locator('#bilingual').isDisabled())
  viewer.send(0, chinese(0, 20))
  await waitForSubtitle(page, '火车到了第0站。')
  await mode('翻译中')
  await page.clock.runFor(200)
  assert.equal((await readGlasses(page))[0], '火车到了第0站。')
  assert.match(await status(), /^播放中 00:0\d$/)
  // Both languages are available for the lines that are ready.
  await page.locator('#bilingual').click()
  await waitForSubtitle(page, '火车到了第0站。\n' + english(0))
  // Lines that are not ready show the original, and take over later on their own.
  await seekFromPhone(page, '0:25:01')
  await waitForSubtitle(page, english(25))
  const jumped = await service.until(2)
  assert.equal(calls.translations[1].at, 25)
  jumped.send(0, chinese(0, 20))
  jumped.send(25, chinese(25, 20))
  await waitForSubtitle(page, '火车到了第25站。\n' + english(25))
  // A line that is ready replaces the original during a pause too.
  await seekFromPhone(page, '0:50:01')
  await page.locator('#pausePlayback').click()
  await waitForSubtitle(page, english(50))
  await mode('翻译中')
  assert.match(await status(), /^⏸暂停中 50:0\d$/)
  const last = await service.until(3)
  last.send(50, chinese(50, 20))
  await waitForSubtitle(page, '火车到了第50站。\n' + english(50))
  last.send(0, chinese(0, 50)); last.send(70, chinese(70, 10)); last.finish()
  await mode('影片字幕')
  assert.match(await status(), /^⏸暂停中 50:0\d$/)
  await page.reload(); await pick(); await mode('影片字幕')
  await seekFromPhone(page, '1:19:01')
  await waitForSubtitle(page, '火车到了第79站。')
  assert.equal(calls.translations.length, 3); assert.equal(await mic(), false); assert.equal(calls.stt.length, 0)
})

test('a slow save of the original does not delay the translation or replace it later', async t => {
  const service = await pieces(t)
  const { page, calls, mode, pick } = await launch(t, {
    languages: ['eng'], stream: service.url, track: () => playbackFile('srt', english),
  })
  await page.evaluate(() => { window.deviceStorageWait = new Promise(resolve => { window.finishSaving = resolve }) })
  await pick(); await mode('翻译中')
  const viewer = await service.until(1)
  viewer.send(0, chinese(0, 80)); viewer.finish()
  await mode('影片字幕')
  await waitForSubtitle(page, '火车到了第0站。')
  await page.evaluate(() => window.finishSaving())
  await page.waitForFunction(() => Object.values(localStorage).some(value => value.includes('火车到了第79站')))
  await page.reload(); await pick(); await mode('影片字幕')
  await waitForSubtitle(page, '火车到了第0站。')
  assert.equal(calls.translations.length, 1)
})

test('a jump asks for the new scene first, and not for a scene that is ready or on its way', async t => {
  const service = await pieces(t)
  const { page, calls, mode, pick } = await launch(t, {
    languages: ['eng'], stream: service.url, track: () => playbackFile('srt', english),
  })
  await pick(); await mode('翻译中')
  const first = await service.until(1)
  first.send(0, chinese(0, 20))
  await waitForSubtitle(page, '火车到了第0站。')
  await seekFromPhone(page, '0:05:01'); await waitForSubtitle(page, '火车到了第5站。')
  assert.equal(calls.translations.length, 1)
  await seekFromPhone(page, '0:40:01')
  await service.until(2)
  assert.equal(calls.translations[1].at, 40)
  while (!first.left) await sleep(5)
  await seekFromPhone(page, '0:43:01'); await waitForSubtitle(page, english(43))
  assert.equal(calls.translations.length, 2)
  await seekFromPhone(page, '0:10:30')
  const third = await service.until(3)
  // Between two lines, the next one matters.
  assert.equal(calls.translations[2].at, 11)
  third.send(0, chinese(0, 80)); third.finish()
  await mode('影片字幕')
  assert.equal(calls.translations.length, 3)
})

test('a failure halfway keeps the Chinese lines, saves no partial film, and a new pick continues', async t => {
  const service = await pieces(t)
  const { page, calls, mode, pick, status } = await launch(t, {
    languages: ['eng'], stream: service.url, track: () => playbackFile('srt', english),
  })
  await pick(); await mode('翻译中')
  const first = await service.until(1)
  first.send(0, chinese(0, 20))
  await waitForSubtitle(page, '火车到了第0站。')
  first.fail()
  await page.getByText('翻译失败', { exact: true }).waitFor()
  await mode('部分翻译')
  await page.clock.fastForward(2500)
  assert.match(await status(), /^播放中 00:0\d$/)
  await seekFromPhone(page, '0:19:01'); await waitForSubtitle(page, '火车到了第19站。')
  await seekFromPhone(page, '0:20:01'); await waitForSubtitle(page, english(20))
  assert.equal(calls.translations.length, 1)
  const saved = await page.evaluate(() => Object.entries(localStorage).filter(([, value]) => value.includes('火车')).length)
  assert.equal(saved, 0)
  await pick()
  const second = await service.until(2)
  second.send(0, chinese(0, 80)); second.finish()
  await mode('影片字幕')
  await seekFromPhone(page, '0:20:01'); await waitForSubtitle(page, '火车到了第20站。')
})

test('a lost connection is opened again, and a piece in another language is not shown', async t => {
  const service = await pieces(t)
  const { page, calls, mode, pick } = await launch(t, {
    languages: ['eng'], stream: service.url, track: () => playbackFile('srt', english),
  })
  await pick(); await mode('翻译中')
  const first = await service.until(1)
  first.send(0, Array.from({ length: 20 }, (_, i) => 'Une autre langue ' + i))
  first.send(20, chinese(20, 20))
  await seekFromPhone(page, '0:21:01'); await waitForSubtitle(page, '火车到了第21站。')
  first.drop()
  await page.clock.fastForward(1200)
  const second = await service.until(2)
  await mode('翻译中')
  await seekFromPhone(page, '0:00:01'); await waitForSubtitle(page, english(0))
  second.send(0, chinese(0, 80)); second.finish()
  await mode('影片字幕')
  assert.equal(calls.translations.length, 2)
})

test('importing a file keeps the current subtitles on screen until the new ones are ready', async t => {
  const lookup = gate(), started = gate()
  let wait = false
  const { page, mode, pick, status, opts } = await launch(t, {
    languages: ['zhs', 'eng'],
    beforeAddon: async () => { if (wait) { started.release(); await lookup.promise } },
    track: (_id, lang) => playbackFile('srt', lang === 'zhs' ? i => '旧字幕第' + i + '句' : english),
  })
  await pick(); await mode('影片字幕')
  await page.locator('#bilingual').click()
  await seekFromPhone(page, '0:30:01'); await waitForSubtitle(page, '旧字幕第30句\n' + english(30))
  wait = true
  // The imported copy has another timeline, so it needs a new lookup.
  opts.track = (_id, lang) => playbackFile('srt', lang === 'zhs' ? i => '新字幕第' + i + '句' : english, i => 21000 + i * 137)
  await page.getByText('使用片源字幕', { exact: true }).click()
  const importFile = (name, text) => page.locator('#playbackFile').setInputFiles({ name, mimeType: 'application/x-subrip', buffer: Buffer.from(text) })
  await importFile('copy.srt', playbackFile('srt', i => 'A different copy of the film ' + i + '.', i => 21000 + i * 137))
  await started.promise
  await page.clock.runFor(400)
  assert.equal(await page.locator('#subtitle').innerText(), '旧字幕第30句\n' + english(30))
  assert.deepEqual((await readGlasses(page))[0].split('\n').length >= 2, true)
  await mode('影片字幕')
  assert.match(await status(), /^播放中 30:0\d$/)
  assert.match(await page.locator('#playbackFileDetail').innerText(), /正在准备字幕…/)
  assert.ok(await page.locator('#correct').isEnabled())
  lookup.release()
  await page.waitForFunction(() => !document.querySelector('#playbackFileDetail').textContent.includes('正在准备字幕'))
  assert.match(await page.locator('#playbackFileDetail').innerText(), /copy\.srt/)
  assert.match(await status(), /^播放中 30:0\d$/)
  assert.doesNotMatch(await page.locator('#subtitle').innerText(), /旧字幕/)
  // A file that cannot be read changes nothing.
  const shown = await page.locator('#subtitle').innerText()
  await importFile('broken.srt', 'no time codes')
  await page.waitForFunction(() => !document.querySelector('#playbackFileDetail').textContent.includes('正在准备字幕'))
  assert.equal(await page.locator('#subtitle').innerText(), shown)
  assert.match(await page.locator('#playbackFileDetail').innerText(), /copy\.srt · ./)
})

test('a translation goes on while an imported file is prepared, and stops when that file takes over', async t => {
  const service = await pieces(t)
  const lookup = gate(), started = gate()
  let wait = false
  const { page, calls, mode, pick } = await launch(t, {
    languages: ['eng'], stream: service.url, track: () => playbackFile('srt', english),
    beforeAddon: async () => { if (wait) { started.release(); await lookup.promise } },
  })
  await pick(); await mode('翻译中')
  const first = await service.until(1)
  wait = true
  await page.getByText('使用片源字幕', { exact: true }).click()
  await page.locator('#playbackFile').setInputFiles({ name: 'copy.srt', mimeType: 'application/x-subrip',
    buffer: Buffer.from(playbackFile('srt', i => 'My own copy says this ' + i + '.')) })
  await started.promise
  first.send(0, chinese(0, 20))
  await waitForSubtitle(page, '火车到了第0站。')
  await mode('翻译中')
  lookup.release()
  const second = await service.until(2)
  assert.equal(calls.translations[1].cues[0].text, 'My own copy says this 0.')
  while (!first.left) await sleep(5)
  await waitForSubtitle(page, 'My own copy says this 0.')
  second.send(0, chinese(100, 80)); second.finish()
  await mode('影片字幕')
  await waitForSubtitle(page, '火车到了第100站。')
})

test('an English file stays playable with translation unconfigured', async t => {
  const { page, calls, pick, mode, mic } = await launch(t, { languages: ['eng'], translatorReady: false })
  await pick(); await mode('原文字幕'); await page.getByText('翻译未配置', { exact: true }).waitFor()
  assert.ok(await page.locator('#bilingual').isDisabled())
  assert.equal(await page.locator('#subtitle').innerText(), 'At the beginning')
  assert.equal(await mic(), false); assert.equal(calls.translations.length, 0)
})

test('an English-only original remains available after reopening with the subtitle providers offline', async t => {
  const { page, calls, opts, pick, mode } = await launch(t, { languages: ['eng'], translatorReady: false })
  await pick(); await mode('原文字幕')
  const downloaded = calls.downloads.length
  opts.languages = []
  opts.restStatus = 503
  await page.reload(); await pick(); await mode('原文字幕')
  assert.equal(await page.locator('#subtitle').innerText(), 'At the beginning')
  assert.equal(calls.downloads.length, downloaded)
  assert.equal(calls.translations.length, 0)

  opts.translatorReady = true
  await page.reload(); await pick(); await mode('影片字幕')
  assert.equal(await page.locator('#subtitle').innerText(), '整轨译文1')
  assert.equal(calls.downloads.length, downloaded)
  assert.equal(calls.translations.length, 1)
})

for (const failure of ['deny', 'throw']) {
  test('subtitle download survives reopening when device storage reports ' + failure, async t => {
    const { page, calls, opts, pick, mode } = await launch(t, { deviceStorageFailure: failure })
    await pick(); await mode('影片字幕')
    opts.languages = []
    await page.reload(); await pick(); await mode('影片字幕')
    assert.equal(await page.locator('#subtitle').innerText(), '片头tt0000101')
    assert.equal(calls.downloads.length, 2)
  })
}

test('the translated track is automatically saved with every original timecode and cue in order', async t => {
  const { page, mode, pick } = await launch(t, { languages: ['eng'] })
  await pick(); await mode('影片字幕')
  assert.equal(await page.getByText('保存 SRT 字幕', { exact: true }).count(), 0)
  const saved = await page.evaluate(async () => {
    const { cacheKey, loadSubtitles } = await import('/src/cache.ts')
    const { waitForEvenAppBridge } = await import('/tests/bridge.mjs')
    const movie = await loadSubtitles(await waitForEvenAppBridge(), cacheKey('tt0000101', 'zh', 'en'), 'zh')
    return movie && { kind: movie.displayKind, cues: movie.displayLines.map(l => [l.start, l.end, l.text]) }
  })
  assert.equal(saved?.kind, 'translated')
  assert.deepEqual(saved.cues, [[0, 1000, '整轨译文1'], [1000, 15000, '整轨译文2'],
    [2400000, 2405000, '整轨译文3'], [2405000, 2410000, '整轨译文4']])
})

test('manual movie lookup pairs the Chinese file with the matching-rate English release for calibration', async t => {
  const { calls, mode, pick, speak, page } = await launch(t, {
    track: (id, lang) => subtitles(id, lang === 'bluray-zh' ? 'zhs' : 'eng'),
    releases: id => [['eng', 'dvd', 25000], ['eng', 'bluray', 23980], ['zhs', 'bluray-zh', 23976]]
      .map(([lang, release, fpsMilli]) => ({ lang, fpsMilli, movieReleaseName: release, url: 'https://subs5.strem.io/' + id + '/' + release })),
  })
  await pick(); await mode('影片字幕')
  assert.deepEqual(calls.downloads.map(d => d.lang), ['bluray-zh', 'bluray'])
  await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
  await page.getByText('校正完成', { exact: true }).waitFor()
  assert.equal(calls.translations.length, 0)
})

test('manual correction includes recording and transcription time when the network is slow', async t => {
  const pending = gate(), release = gate()
  const { page, mode, pick, speak } = await launch(t, { recognize: async () => { pending.release(); await release.promise; return cue } })
  await pick(); await mode('影片字幕'); await page.locator('#correct').click(); await speak()
  await page.clock.fastForward(3400); await pending.promise; await page.clock.fastForward(3500); release.release()
  await page.getByText('校正完成', { exact: true }).waitFor()
  assert.match(await page.locator('#subtitle').innerText(), /下一句/)
})

test('the catalogue and public tracks work without any provider credentials or microphone', async t => {
  const { page, mode, pick, calls, mic } = await launch(t, { settings: '' })
  assert.equal(await mic(), false)
  await pick('2015'); await mode('影片字幕')
  assert.match(await page.locator('#subtitle').innerText(), /片头/)
  assert.ok(await page.locator('#correct').isDisabled())
  await page.locator('#correct').evaluate(button => button.click())
  assert.equal(await page.evaluate(() => window.testGlasses.micRequests.some(Boolean)), false)
  assert.equal(calls.rest.length + calls.stt.length + calls.translations.length, 0)
})

test('Chinese-only playback has no source cues to calibrate and never opens the microphone', async t => {
  const { page, calls, mode, pick, mic } = await launch(t, { languages: ['zhs'] })
  await pick(); await mode('影片字幕')
  assert.ok(await page.locator('#bilingual').isDisabled())
  assert.equal(await page.locator('#subtitle').innerText(), '片头tt0000101')
  await page.locator('#correct').evaluate(button => button.click())
  assert.equal(await mic(), false)
  assert.equal(await page.evaluate(() => window.testGlasses.micRequests.some(Boolean)), false)
  assert.deepEqual(calls.stt, [])
})

test('permission denial affects only calibration and leaves the selection and timeline active', async t => {
  const { page, mode, pick, calls, mic, status } = await launch(t, { denyMic: true })
  await pick(); await mode('影片字幕')
  assert.equal(await page.evaluate(() => window.testGlasses.micRequests.some(Boolean)), false)
  await page.evaluate(() => window.testGlasses.closeReplies.push('refused', 'refused'))
  await page.locator('#correct').click()
  await page.getByText('麦克风未开启', { exact: true }).waitFor()
  assert.equal(await mic(), false); assert.equal(calls.stt.length, 0)
  assert.equal(await page.evaluate(() => window.testGlasses.micRequests.filter(Boolean).length), 1)
  assert.equal(await page.locator('#movieSearch').inputValue(), 'One Film (1995)')
  await page.clock.runFor(180)
  assert.deepEqual(await readGlasses(page), ['片头tt0000101', '麦克风未开启'])
  const detail = page.locator('#calibrationDetail')
  assert.ok(await detail.isVisible())
  assert.match(await detail.innerText(), /未确认开启/)
  const detailBelowAction = await detail.evaluate(el =>
    el.getBoundingClientRect().top >= document.querySelector('#correct').getBoundingClientRect().bottom)
  assert.ok(detailBelowAction)
  await page.clock.fastForward(2500)
  assert.equal(await status(), '播放中 00:02')
  assert.match(await page.locator('#subtitle').innerText(), /第二句/)
  assert.match(await detail.innerText(), /未确认开启/)
  await pick('2015', 'new film'); await mode('影片字幕')
  assert.equal(await detail.textContent(), '')
})

test('REST fallback uses the exact numeric IMDb ID and language; the browser sends no provider key', async t => {
  const { calls, mode, pick } = await launch(t, {
    languages: ['eng'], rest(url) {
      if (url.pathname.endsWith('/download')) return { link: 'https://subtitle.test/film.srt' }
      return { data: [
        { attributes: { language: 'zh-CN', feature_details: { imdb_id: 202 }, files: [{ file_id: 222 }] } },
        { attributes: { language: 'zh-CN', feature_details: { imdb_id: 101 }, files: [{ file_id: 111 }] } },
      ] }
    },
  })
  await pick(); await mode('影片字幕')
  assert.equal(calls.rest[0].params.imdb_id, '101')
  assert.equal(calls.rest[0].params.languages, 'ze,zh-ca,zh-cn,zh-tw')
  assert.equal(calls.rest[1].body.file_id, 111)
  assert.ok(calls.rest.every(call => call.credentials === undefined))
})

test('a newer search or erasing the field prevents old candidates returning', async t => {
  const slow = gate(), started = gate()
  const { page } = await launch(t, {
    catalog: async q => { if (q === 'Old') { started.release(); await slow.promise; return [films[0]] } return [films[1]] },
  })
  const input = page.getByLabel('搜索片名')
  await input.fill('Old'); await started.promise; await input.fill('New')
  await page.getByRole('button', { name: 'One Film (2015)' }).waitFor()
  slow.release(); await sleep(100)
  assert.equal(await page.locator('.movie-result').count(), 1)
  await input.fill(''); await sleep(350)
  assert.equal(await page.locator('.movie-result').count(), 0)
})

test('a failed calibration request closes the mic and the next manual attempt can recover', async t => {
  const { page, opts, speak, pick, mode, mic, calls } = await launch(t, { sttStatus: 503 })
  await pick(); await mode('影片字幕')
  await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
  await page.waitForFunction(() => !document.querySelector('#correct').disabled)
  assert.equal(await mic(), false)
  assert.equal(await page.locator('#movieSearch').inputValue(), 'One Film (1995)')
  assert.equal(calls.stt.length, 1)
  await page.clock.runFor(200)
  assert.deepEqual(await readGlasses(page), ['第二句tt0000101', '语音识别失败'])
  assert.equal(await page.evaluate(() => window.testGlasses.frames.some(frame => frame.containerName === 'calibration' && frame.content === '校正完成')), false)
  const detail = page.locator('#calibrationDetail')
  assert.ok(await detail.isVisible())
  const summary = await detail.innerText()
  assert.match(summary, /503/)
  assert.match(summary, /收到.*秒/)
  await page.clock.fastForward(2400)
  assert.match(await page.locator('#status').innerText(), /^播放中 00:\d{2}$/)
  assert.equal(await detail.innerText(), summary)
  opts.sttStatus = 200
  await page.locator('#correct').click(); await speak()
  await page.clock.fastForward(1950)
  assert.equal(await page.locator('#status').innerText(), '采样中')
  assert.deepEqual(await readGlasses(page), ['第二句tt0000101', '采样中'])
  await page.clock.fastForward(1450)
  await page.getByText('校正完成', { exact: true }).waitFor()
  assert.equal(await mic(), false); assert.equal(calls.stt.length, 2)
})

test('silence during drift correction closes the microphone without a speech request', async t => {
  const { page, calls, mode, pick, mic } = await launch(t)
  await pick(); await mode('影片字幕')
  await page.locator('#correct').click()
  await page.evaluate(() => window.testGlasses.audio(0, 25))
  await page.clock.fastForward(12100)
  await page.getByText('请放大音量再试', { exact: true }).waitFor()
  assert.equal(await mic(), false); assert.equal(calls.stt.length, 0)
  await page.clock.runFor(200)
  assert.deepEqual(await readGlasses(page), ['第二句tt0000101', '请放大音量再试'])
  await page.clock.runFor(1500)
  assert.equal(await page.locator('#status').innerText(), '请放大音量再试')
  assert.deepEqual(await readGlasses(page), ['第二句tt0000101', ''])
  await page.clock.fastForward(600)
  assert.match(await page.locator('#status').innerText(), /^播放中 00:1[45]$/)
  assert.equal(await page.evaluate(() => window.testGlasses.frames.some(frame => frame.containerName === 'calibration' && frame.content === '校正完成')), false)
})

test('one brief mic bump does not hide the volume prompt for barely measurable dialogue', async t => {
  const { page, calls, mode, pick, mic } = await launch(t)
  await pick(); await mode('影片字幕'); await page.locator('#correct').click()
  await page.evaluate(() => {
    const bump = Int16Array.from({ length: 320 }, (_, i) => i % 20 < 10 ? 1600 : -1600)
    window.testGlasses.emit({ audioEvent: { audioPcm: new Uint8Array(bump.buffer) } })
    for (const amplitude of [3, 5, 4, 6, 3]) window.testGlasses.audio(5, 0, amplitude)
    window.testGlasses.audio(0, 10)
  })
  await page.clock.fastForward(12100)
  await page.locator('#status').getByText('请放大音量再试', { exact: true }).waitFor()
  assert.equal((await readGlasses(page))[1], '请放大音量再试')
  assert.match(await page.locator('#calibrationDetail').innerText(), /收到.*3\.5 秒/)
  assert.equal(calls.stt.length, 0)
  assert.equal(await mic(), false)
})

test('temporary calibration feedback restores the paused timestamp or ended state', async t => {
  const { page, mode, pick, status } = await launch(t)
  await pick(); await mode('影片字幕')
  await page.clock.fastForward(3500)
  const tap = () => page.evaluate(() => window.testGlasses.emit({ textEvent: {} }))
  await tap()
  const frozen = await status()
  assert.equal(frozen, '⏸暂停中 00:03')
  for (const expected of [frozen, '字幕已播完']) {
    if (expected === '字幕已播完') {
      await tap()
      await page.clock.fastForward(2500000)
      assert.match(await status(), /^字幕已播完/)
    }
    const resting = await status()
    await page.locator('#correct').click()
    await page.evaluate(() => window.testGlasses.audio(0, 1))
    await page.clock.fastForward(12100)
    await page.getByText('请放大音量再试', { exact: true }).waitFor()
    await page.clock.fastForward(2200)
    assert.equal(await status(), resting)
    await page.clock.fastForward(6000)
    assert.equal(await status(), resting)
  }
})

test('a previous film’s feedback timeout cannot overwrite the next film’s loading state or clock', async t => {
  const waiting = gate(), release = gate()
  const { page, mode, pick, status } = await launch(t, {
    beforeAddon: async id => { if (id === films[1].id) { waiting.release(); await release.promise } },
  })
  t.after(() => release.release())
  await pick(); await mode('影片字幕')
  await page.locator('#correct').click()
  await page.evaluate(() => window.testGlasses.audio(0, 1))
  await page.clock.fastForward(12100)
  await page.getByText('请放大音量再试', { exact: true }).waitFor()
  await pick('2015', 'new film'); await waiting.promise
  await page.clock.fastForward(3000)
  await mode('加载字幕中')
  assert.equal(await status(), '')
  release.release(); await mode('影片字幕')
  assert.equal(await status(), '播放中 00:00')
})

test('a delayed correction cannot change the clock of a subsequently selected film', async t => {
  const slow = gate(), started = gate()
  const { page, mode, pick, speak, status, mic } = await launch(t, {
    recognize: async () => { started.release(); await slow.promise; return cue },
  })
  await pick(); await mode('影片字幕')
  await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400); await started.promise
  await pick('2015', 'new film'); await mode('影片字幕'); slow.release(); await sleep(100)
  assert.match(await page.locator('#selectedMovie').innerText(), /One Film \(2015\)/); assert.equal(await mic(), false)
  assert.notEqual(await status(), '校正完成')
  await page.clock.runFor(1300)
  assert.match(await page.evaluate(() => window.testGlasses.containers.subtitle.content), /tt0000202/)
  assert.equal(await page.evaluate(() => window.testGlasses.containers.calibration.content.trim()), '')
  assert.equal(await page.evaluate(() => window.testGlasses.frames.some(frame => frame.containerName === 'calibration' && frame.content === '校正完成')), false)
})

test('selecting a new film during audio capture closes the mic without uploading the abandoned sample', async t => {
  const { page, mode, pick, speak, calls, mic } = await launch(t)
  await pick('1995'); await mode('影片字幕')
  await page.locator('#correct').click(); assert.equal(await mic(), true); await speak()
  await pick('2015', 'Film'); await mode('影片字幕'); assert.equal(await mic(), false)
  await page.clock.fastForward(2800)
  assert.deepEqual(calls.stt, [])
  assert.match(await page.locator('#selectedMovie').innerText(), /One Film \(2015\)/)
  await page.clock.runFor(200)
  assert.match(await page.evaluate(() => window.testGlasses.containers.subtitle.content), /tt0000202/)
  assert.equal(await page.evaluate(() => window.testGlasses.frames.some(frame => frame.containerName === 'calibration' && frame.content === '采样完成校正字幕中')), false)
})

test('a delayed permission grant after changing films cannot leave the microphone recording', async t => {
  const { page, mode, pick, calls } = await launch(t)
  await pick('1995'); await mode('影片字幕')
  await page.evaluate(() => {
    const device = window.testGlasses
    device.pendingMicPermission = new Promise(resolve => { device.grantMic = resolve })
  })
  await page.locator('#correct').click()
  await page.waitForFunction(() => window.testGlasses.micRequests.includes(true))
  assert.equal(await page.evaluate(() => window.testGlasses.mic), false)
  assert.equal(await page.evaluate(() => window.testGlasses.containers.calibration.content), '采样中')
  await pick('2015', 'Film'); await mode('影片字幕')
  await page.evaluate(() => window.testGlasses.grantMic())
  await page.waitForFunction(() => window.testGlasses.micChanges.includes(true) && !window.testGlasses.mic)
  assert.deepEqual(calls.stt, [])
  assert.match(await page.locator('#selectedMovie').innerText(), /One Film \(2015\)/)
})

test('a damaged cache is redownloaded and replaced', async t => {
  const { page, mode, pick, calls } = await launch(t)
  await pick(); await mode('影片字幕')
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) localStorage.setItem(k, '{bad json') })
  await page.reload(); await pick(); await mode('影片字幕')
  assert.equal(calls.downloads.length, 4)
})

test('system exit during the calibration window closes the mic and prevents a transcription', async t => {
  const { page, mic, pick, mode, speak, calls } = await launch(t)
  await pick(); await mode('影片字幕')
  await page.locator('#correct').click(); assert.equal(await mic(), true); await speak()
  await page.evaluate(() => window.testGlasses.emit({ sysEvent: { eventType: 7 } }))
  assert.equal(await mic(), false)
  const count = await page.evaluate(() => window.testGlasses.frames.length)
  await page.clock.fastForward(3000); await sleep(120)
  assert.equal(await page.evaluate(() => window.testGlasses.frames.length), count)
  assert.equal(calls.stt.length, 0)
})

test('manual calibration anchors a multi-cue transcript at its first line and rejects repeated scenes', async t => {
  const english = ['Check the boiler', 'Find the toolbox', 'Bring the ladder']
  const chinese = ['检查锅炉', '找到工具箱', '拿来梯子']
  const ranges = [['00,000', '02,500'], ['02,500', '05,000'], ['05,000', '08,000']]
  const { page, mode, pick, speak, calls } = await launch(t, {
    transcript: english.join('. '),
    track(id, lang) {
      const rows = lang === 'zhs' ? chinese : english
      const minutes = id === films[1].id ? ['02', '04'] : ['02']
      return minutes.flatMap(min => ranges.map(([start, end], i) =>
        '00:' + min + ':' + start + ' --> 00:' + min + ':' + end + '\n' + rows[i]))
        .map((subtitle, i) => (i + 1) + '\n' + subtitle).join('\n\n')
    },
  })
  for (const repeated of [false, true]) {
    await pick(repeated ? '2015' : '1995'); await mode('影片字幕')
    await page.locator('#correct').click(); await speak(); await page.clock.fastForward(3400)
    await page.getByText(repeated ? '未匹配到字幕' : '校正完成', { exact: true }).waitFor()
    if (!repeated) {
      assert.equal(await page.locator('#subtitle').innerText(), '找到工具箱')
      assert.match(await page.locator('#source').innerText(), /\[02:0[34]\]/)
    }
  }
  assert.equal(calls.stt.length, 2)
})

test('tolerant SRT/VTT parsing, cue boundaries, multilingual layout and ambiguous match rejection', async t => {
  const { page } = await launch(t)
  const values = await page.evaluate(async () => {
    const { parseSubtitles } = await import('/src/srt/parse.ts')
    const { findActiveLine } = await import('/src/srt/timeline.ts')
    const { lockPosition } = await import('/src/srt/match.ts')
    const { wrapSubtitle } = await import('/src/subtitles.ts')
    const lines = parseSubtitles('WEBVTT\n\n00:03.000 --> 00:04.000 line:80%\nLater\n\n00:01.000 --> 00:02.000\n<i>早安</i>\n\nbad\nno time')
    const duplicates = [0, 90000].map(start => ({ start, text: 'We saw that blue suitcase' }))
    const wrapped = wrapSubtitle('电影字幕。A long passage of mixed Chinese and English. '.repeat(12))
    return [lines.map(x => x.text), findActiveLine(lines, 1000)?.text, findActiveLine(lines, 2000), lockPosition(duplicates, ['okay']), lockPosition(duplicates, ['We saw that blue suitcase']), wrapped.split('\n').length]
  })
  assert.deepEqual(values, [['早安', 'Later'], '早安', null, null, null, 2])
})
