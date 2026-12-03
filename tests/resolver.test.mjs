import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { serializeSrt } from '../src/srt/parse.ts'

const choice = { imdbId: 'tt0808151', title: 'Angels & Demons', year: 2009 }
const text = { en: 'The bells are ringing.', zh: '钟响了。', ja: '鐘が鳴っています。', ko: '종이 울려요.' }
const lines = (lang, offset = 0) => Array.from({ length: 100 }, (_, i) => ({
  index: i + 1, start: i * 60_000 + offset, end: i * 60_000 + offset + 2500, text: text[lang],
}))
// The same film with a scene missing near the middle: no single move can join them.
const recut = lang => lines(lang).map((line, i) => i < 45 ? line : { ...line, start: line.start + 22_000, end: line.end + 22_000 })
const diskEnglish = { releaseName: 'Angels.and.Demons.2009.en.srt', lines: lines('en') }
const listed = (lang, id, name = '') => ({ id, lang, url: 'https://tracks.example/' + id, movieReleaseName: name })
const restFile = (lang, id, release, more = {}) => ({ attributes: { language: lang, release, fps: 23.976,
  feature_details: { imdb_id: 808151 }, files: [{ file_id: id, file_name: release }], ...more } })

let server, dir, resolveChoice
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'subtitle-resolver-'))
  await writeFile(join(dir, '.env'), 'VITE_HAS_SUB_REST=1\n')
  server = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false, envDir: dir, cacheDir: join(dir, 'vite'), server: { middlewareMode: true, hmr: false, watch: null } })
  ;({ resolveChoice } = await server.ssrLoadModule('/src/movie/subtitles.ts'))
})
after(async () => { await server?.close(); if (dir) await rm(dir, { recursive: true, force: true }) })

function provider(t, { catalog = [], tracks = {}, search = () => [], offline = false, runtime }) {
  const calls = { searches: [], files: [], catalog: 0 }
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input, 'https://service.example')
    if (offline) throw new TypeError('offline')
    if (url.hostname === 'v3-cinemeta.strem.io') return Response.json({ meta: { runtime } })
    if (url.hostname === 'opensubtitles-v3.strem.io') {
      calls.catalog++
      return Response.json({ subtitles: catalog })
    }
    if (url.pathname.endsWith('/subtitles')) {
      const lang = url.searchParams.get('languages')
      const page = Number(url.searchParams.get('page') ?? '1')
      calls.searches.push({ lang, page })
      return Response.json({ total_pages: 70, data: search(lang, page) })
    }
    if (url.pathname.endsWith('/download')) {
      const id = JSON.parse(init.body).file_id
      return Response.json({ link: 'https://tracks.example/' + id })
    }
    assert.equal(url.hostname, 'tracks.example')
    const id = url.pathname.slice(1)
    calls.files.push(id)
    const captions = tracks[id]
    return captions ? new Response(serializeSrt(captions)) : new Response(null, { status: 404 })
  })
  return calls
}

test('already available matching Chinese wins over translating the English track from this copy', async t => {
  const chinese = lines('zh', 180)
  const calls = provider(t, { catalog: [listed('zhs', 'chinese'), listed('eng', 'other')], tracks: { chinese } })
  const movie = await resolveChoice(choice, 'en', 'zh', undefined, 'auto', undefined, diskEnglish)
  assert.equal(movie.displayKind, 'downloaded')
  assert.equal(movie.displayLanguage, 'zh')
  assert.deepEqual(movie.displayLines, chinese)
  assert.equal(movie.matchLines, diskEnglish.lines)
  assert.deepEqual(calls.files, ['chinese'])
  assert.deepEqual(calls.searches, [])
})

test('mismatched Chinese or failed downloads fall back to the supplied complete English timeline without paging', async t => {
  const calls = provider(t, { catalog: [listed('eng', 'internet-original'), listed('zhs', 'wrong-timing')],
    tracks: { 'wrong-timing': recut('zh') },
    search: lang => lang === 'ze,zh-ca,zh-cn,zh-tw' ? [restFile('zh-cn', 1201, 'Unknown disc')] : [] })
  const movie = await resolveChoice(choice, 'en', 'zh', undefined, 'theatrical', undefined, diskEnglish)
  assert.equal(movie.displayKind, 'source')
  assert.equal(movie.displayLanguage, 'en')
  assert.equal(movie.displayLines, diskEnglish.lines)
  assert.equal(movie.matchLines, diskEnglish.lines)
  assert.deepEqual(calls.files, ['wrong-timing', '1201'])
  assert.deepEqual(calls.searches, [{ lang: 'ze,zh-ca,zh-cn,zh-tw', page: 1 }])
})

for (const language of ['ja', 'ko']) {
  test(language + ' can translate a provider English file while keeping calibration empty', async t => {
    const english = lines('en')
    const calls = provider(t, { catalog: [listed('eng', 'english', 'Theatrical Cut'),
      listed('zhs', 'wrong-cut', 'Extended Edition')], tracks: { english } })
    const movie = await resolveChoice(choice, language, 'zh', undefined, 'theatrical')
    assert.equal(movie.displayKind, 'source')
    assert.equal(movie.displayLanguage, 'en')
    assert.deepEqual(movie.displayLines, english)
    assert.deepEqual(movie.matchLines, [])
    assert.deepEqual(calls.files, ['english'])
    assert.ok(calls.searches.every(({ page }) => page === 1))
  })

  test(language + ' uses the supplied English for translation and the matching original for calibration', async t => {
    const native = lines(language)
    const calls = provider(t, { catalog: [listed(language === 'ja' ? 'jpn' : 'kor', 'native'), listed('eng', 'other')],
      tracks: { native } })
    const movie = await resolveChoice(choice, language, 'zh', undefined, 'auto', undefined, diskEnglish)
    assert.equal(movie.displayKind, 'source')
    assert.equal(movie.displayLines, diskEnglish.lines)
    assert.deepEqual(movie.matchLines, native)
    assert.deepEqual(calls.files, ['native'])
  })
}

test('an English track already obtained from the film survives both subtitle services being offline', async t => {
  provider(t, { offline: true })
  const movie = await resolveChoice(choice, 'ko', 'zh', undefined, 'auto', undefined, diskEnglish)
  assert.equal(movie.displayLines, diskEnglish.lines)
  assert.deepEqual(movie.matchLines, [])
})

test('a supplied English track labeled for another cut is rejected before a catalog request', async t => {
  const calls = provider(t, {})
  await assert.rejects(resolveChoice(choice, 'en', 'zh', undefined, 'theatrical', undefined,
    { ...diskEnglish, releaseName: 'Angels.and.Demons.Extended.en.srt' }), /剪辑不一致/)
  assert.equal(calls.catalog, 0)
})

test('Angels & Demons theatrical pairs the verified English and R3DVD Chinese from their first pages', async t => {
  const calls = provider(t, {
    search: lang => lang === 'en' ? [restFile('en', 8336977, 'Angels.&.Demons.2009.BrRip.x264.YIFY (Not Extended)')] :
      [restFile('zh-tw', 4328586, 'Angels And Demons -R3DVD'), restFile('zh-cn', 900, 'Extended Edition')],
    tracks: { 8336977: lines('en'), 4328586: lines('zh', 200) },
  })
  const movie = await resolveChoice(choice, 'en', 'zh', undefined, 'theatrical')
  assert.equal(movie.edition, 'theatrical')
  assert.equal(movie.displayKind, 'downloaded')
  assert.equal(movie.releaseName, 'Angels And Demons -R3DVD')
  assert.deepEqual(calls.files, ['8336977', '4328586'])
  assert.deepEqual(calls.searches, [{ lang: 'ze,zh-ca,zh-cn,zh-tw', page: 1 }, { lang: 'en', page: 1 }])
})

test('identical cut labels, opening and final timestamps do not hide a mid-film timing mismatch', async t => {
  const different = lines('zh').map((line, i) => i >= 38 && i < 70
    ? { ...line, start: line.start + 4500, end: line.end + 4500 } : line)
  const disk = { ...diskEnglish, releaseName: 'Film.Theatrical.Cut.en.srt' }
  const calls = provider(t, { catalog: [listed('zhs', 'wrong-middle', 'Theatrical Cut')], tracks: { 'wrong-middle': different } })
  const movie = await resolveChoice(choice, 'en', 'zh', undefined, 'theatrical', undefined, disk)
  assert.equal(movie.displayKind, 'source')
  assert.equal(movie.displayLines, disk.lines)
  assert.deepEqual(calls.files, ['wrong-middle'])
})

test('a cached Chinese track matching every timestamp of a short playback file is reused with zero requests', async t => {
  const disk = { lines: lines('en').slice(0, 4) }
  const cache = { title: 'Angels & Demons (2009)', displayKind: 'downloaded', matchLines: [], displayLines: lines('zh').slice(0, 4) }
  const calls = provider(t, {})
  const movie = await resolveChoice(choice, 'en', 'zh', cache, 'auto', undefined, disk)
  assert.equal(movie.displayKind, 'downloaded')
  assert.equal(movie.displayLines, cache.displayLines)
  assert.equal(movie.matchLines, disk.lines)
  assert.equal(calls.catalog, 0)
})

test('cached matching Chinese is also reused when a Korean calibration track needs to be found', async t => {
  const cache = { title: 'Angels & Demons (2009)', displayKind: 'downloaded', matchLines: [], displayLines: lines('zh') }
  const native = lines('ko')
  const calls = provider(t, { catalog: [listed('kor', 'native'), listed('zhs', 'duplicate')], tracks: { native } })
  const movie = await resolveChoice(choice, 'ko', 'zh', cache, 'auto', undefined, diskEnglish)
  assert.equal(movie.displayLines, cache.displayLines)
  assert.deepEqual(movie.matchLines, native)
  assert.deepEqual(calls.files, ['native'])
  assert.deepEqual(calls.searches, [])
})

test('a subtitle service that never responds cannot block an available English playback file', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let requestedSignal
  t.mock.method(globalThis, 'fetch', (_url, { signal }) => {
    requestedSignal = signal
    return new Promise(() => {})
  })
  const resolving = resolveChoice(choice, 'en', 'zh', undefined, 'auto', undefined, diskEnglish)
  assert.equal(requestedSignal.aborted, false)
  t.mock.timers.tick(15_000)
  const movie = await resolving
  assert.equal(requestedSignal.aborted, true)
  assert.equal(movie.displayLines, diskEnglish.lines)
  assert.equal(movie.matchLines, diskEnglish.lines)
})

test('changing the selected film during a hung lookup cancels instead of returning stale playback captions', async t => {
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}))
  const resolving = resolveChoice(choice, 'en', 'zh', undefined, 'auto', controller.signal, diskEnglish)
  controller.abort()
  await assert.rejects(resolving, { name: 'AbortError' })
})

test('a stalled optional calibration lookup keeps matching unlabeled Chinese already found for the selected cut', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reachedKorean
  const waiting = new Promise(resolve => { reachedKorean = resolve })
  t.mock.method(globalThis, 'fetch', input => {
    const url = new URL(input, 'https://service.example')
    if (url.hostname === 'v3-cinemeta.strem.io') return Response.json({})
    if (url.hostname === 'opensubtitles-v3.strem.io') return Response.json({ subtitles: [listed('zhs', 'disc')] })
    if (url.hostname === 'tracks.example') return new Response(serializeSrt(lines('zh', 120)))
    assert.equal(url.searchParams.get('languages'), 'ko')
    reachedKorean()
    return new Promise(() => {})
  })
  const resolving = resolveChoice(choice, 'ko', 'zh', undefined, 'theatrical', undefined, diskEnglish)
  await waiting
  t.mock.timers.tick(15_000)
  const movie = await resolving
  assert.equal(movie.displayKind, 'downloaded')
  assert.deepEqual(movie.displayLines, lines('zh', 120))
  assert.deepEqual(movie.matchLines, [])
})

test('a previously cached English file survives a hung catalog and cannot become Korean calibration', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}))
  const cache = { title: 'Angels & Demons (2009)', displayKind: 'source', displayLanguage: 'en',
    matchLines: lines('en'), displayLines: lines('en'), edition: 'theatrical' }
  const resolving = resolveChoice(choice, 'ko', 'zh', cache, 'theatrical')
  t.mock.timers.tick(15_000)
  const movie = await resolving
  assert.equal(movie.displayLines, cache.displayLines)
  assert.equal(movie.displayLanguage, 'en')
  assert.deepEqual(movie.matchLines, [])
})

test('new Chinese must follow the existing cached English before it can replace the translation source', async t => {
  const cache = { title: 'Angels & Demons (2009)', displayKind: 'source', displayLanguage: 'en',
    matchLines: lines('en'), displayLines: lines('en'), edition: 'theatrical' }
  const calls = provider(t, { catalog: [listed('zhs', 'wrong', 'Theatrical'), listed('zht', 'match'), listed('eng', 'other')],
    tracks: { wrong: recut('zh'), match: lines('zh', 120) } })
  const movie = await resolveChoice(choice, 'en', 'zh', cache, 'auto')
  assert.equal(movie.displayKind, 'downloaded')
  assert.deepEqual(movie.displayLines, lines('zh', 120))
  assert.equal(movie.matchLines, cache.displayLines)
  assert.deepEqual(calls.files, ['wrong', 'match'])
})

// Cues at uneven intervals, as in a real film, so that only the true shift lines up.
const film = (lang, { shift = 0, count = 600 } = {}) => {
  let time = 60_000
  return Array.from({ length: count }, (_, i) => {
    time += 2500 + (i * 7919 % 9000)
    return { index: i + 1, start: time + shift, end: time + shift + 2000, text: text[lang] + i }
  })
}
const filmMinutes = Math.round(film('en').at(-1).end / 60_000 / 0.95) + ' min'
const ownCopy = { language: 'en', releaseName: 'mine.srt', lines: film('en') }

test('Chinese that runs a second or twenty off this copy is moved onto its clock', async t => {
  for (const shift of [1000, -20_000]) {
    const calls = provider(t, { catalog: [listed('zhs', 'shifted')], tracks: { shifted: film('zh', { shift }) }, runtime: filmMinutes })
    const movie = await resolveChoice(choice, 'en', 'zh', undefined, 'auto', undefined, ownCopy)
    assert.equal(movie.displayKind, 'downloaded')
    assert.deepEqual(movie.displayLines.map(line => line.start), ownCopy.lines.map(line => line.start))
    assert.deepEqual(calls.files, ['shifted'])
    t.mock.restoreAll()
  }
})

test('Chinese that joins two English lines into one cue still matches this copy', async t => {
  const joined = film('zh').filter((_, i) => i % 5 < 3)
  provider(t, { catalog: [listed('zhs', 'joined')], tracks: { joined }, runtime: filmMinutes })
  const movie = await resolveChoice(choice, 'en', 'zh', undefined, 'auto', undefined, ownCopy)
  assert.equal(movie.displayKind, 'downloaded')
  assert.deepEqual(movie.displayLines.map(line => line.start), joined.map(line => line.start))
})

test('a fifth Chinese file is still tried before translating', async t => {
  const wrong = film('zh').map((line, i) => i < 250 ? line : { ...line, start: line.start + 15_000, end: line.end + 15_000 })
  const names = ['a', 'b', 'c', 'd', 'match']
  const calls = provider(t, { catalog: names.map(name => listed('zhs', name)), runtime: filmMinutes,
    tracks: { a: wrong, b: wrong, c: wrong, d: wrong, match: film('zh') } })
  const movie = await resolveChoice(choice, 'en', 'zh', undefined, 'auto', undefined, ownCopy)
  assert.equal(movie.displayKind, 'downloaded')
  assert.deepEqual(movie.displayLines, film('zh'))
  assert.deepEqual(calls.files, names)
})

test('bilingual and Canadian Chinese uploads count as Chinese, after plain Chinese', async t => {
  const search = rows => lang => lang.includes('zh-cn') ? rows : []
  for (const language of ['ze', 'zh-ca']) {
    provider(t, { search: search([restFile(language, 31, 'Upload')]), tracks: { 31: film('zh') }, runtime: filmMinutes })
    assert.equal((await resolveChoice(choice, 'en', 'zh')).displayKind, 'downloaded')
    t.mock.restoreAll()
  }
  const calls = provider(t, { search: search([restFile('ze', 31, 'Both'), restFile('zh-tw', 32, 'Plain')]),
    tracks: { 31: film('zh'), 32: film('zh') }, runtime: filmMinutes })
  await resolveChoice(choice, 'en', 'zh')
  assert.equal(calls.files[0], '32')
})

test('one disc of two, by name or by length, is passed over for complete Chinese', async t => {
  const half = film('zh').slice(0, 300)
  for (const [name, track, runtime] of [['Film CD1 CHT', half], ['Film', half, filmMinutes], ['Film CD2', film('zh'), filmMinutes],
    ['Film', film('zh').map((line, i) => i < 300 ? line : { ...line, text: 'English again' }), filmMinutes]]) {
    const calls = provider(t, { catalog: [listed('zht', 'half', name)], runtime,
      search: lang => lang.includes('zh-cn') ? [restFile('zh-cn', 77, 'Whole.Film')] : [], tracks: { half: track, 77: film('zh') } })
    const movie = await resolveChoice(choice, 'en', 'zh')
    assert.deepEqual(movie.displayLines, film('zh'), name)
    assert.equal(movie.partial, undefined)
    assert.ok(calls.files.includes('77'))
    t.mock.restoreAll()
  }
})

test('without complete Chinese the full original is translated; half a film is the last resort', async t => {
  const half = film('zh').slice(0, 300)
  provider(t, { catalog: [listed('zht', 'half'), listed('eng', 'english')], tracks: { half, english: film('en') }, runtime: filmMinutes })
  const full = await resolveChoice(choice, 'en', 'zh')
  assert.equal(full.displayKind, 'source')
  assert.deepEqual(full.displayLines, film('en'))
  t.mock.restoreAll()
  provider(t, { catalog: [listed('zht', 'half')], tracks: { half }, runtime: filmMinutes })
  const only = await resolveChoice(choice, 'en', 'zh')
  assert.deepEqual([only.displayKind, only.partial, only.displayLines.length], ['downloaded', true, 300])
})

test('the translated original is an official or CC upload, not the most popular one or an AI translation', async t => {
  const tracks = { popular: film('en'), ai: film('en'), cc: film('en', { shift: 400 }), forced: film('en').slice(0, 60) }
  const rows = [restFile('en', 1, 'Popular', { legacy_subtitle_id: 'popular' }),
    restFile('en', 2, 'Robot', { legacy_subtitle_id: 'ai', hearing_impaired: true, ai_translated: true }),
    restFile('en', 3, 'Forced', { legacy_subtitle_id: 'forced', hearing_impaired: true, comments: 'Foreign parts only. Retail' }),
    restFile('en', 4, 'Captions', { legacy_subtitle_id: 'cc', hearing_impaired: true })]
  const calls = provider(t, { catalog: ['popular', 'ai', 'forced', 'cc'].map(id => listed('eng', id)), tracks,
    search: lang => lang === 'en' ? rows : [], runtime: filmMinutes })
  const movie = await resolveChoice(choice, 'en', 'zh')
  assert.deepEqual([movie.displayKind, movie.origin], ['source', 'official'])
  assert.deepEqual(movie.displayLines, tracks.cc)
  assert.ok(!calls.files.includes('ai'))
  t.mock.restoreAll()

  const online = provider(t, { catalog: [listed('eng', 'popular')], tracks: { ...tracks, 9: tracks.cc }, runtime: filmMinutes,
    search: lang => lang === 'en' ? [rows[0], restFile('en', 9, 'Web', { legacy_subtitle_id: 'web', comments: 'Retail subs, not AI-generated' })] : [] })
  assert.equal((await resolveChoice(choice, 'en', 'zh')).origin, 'official')
  assert.ok(online.files.includes('9'))
})

test('ordinary originals are used, marked unconfirmed, when nothing better exists or the details are unavailable', async t => {
  for (const search of [() => [], () => { throw new TypeError('offline') }]) {
    provider(t, { catalog: [listed('eng', 'plain')], tracks: { plain: film('en') }, search, runtime: filmMinutes })
    const movie = await resolveChoice(choice, 'en', 'zh')
    assert.deepEqual([movie.displayKind, movie.origin], ['source', 'unconfirmed'])
    t.mock.restoreAll()
  }
})

test('an official file with less than half of the dialogue is passed over', async t => {
  provider(t, { catalog: [listed('eng', 'thin', 'Retail'), listed('eng', 'whole')], runtime: filmMinutes,
    tracks: { thin: film('en').filter((_, i) => i % 4 === 0), whole: film('en') } })
  assert.deepEqual((await resolveChoice(choice, 'en', 'zh')).displayLines, film('en'))
})

test('a Japanese or Korean file from this copy is the translation source, whatever the dialogue language', async t => {
  for (const language of ['ja', 'ko']) {
    for (const dialogue of [language, 'en']) {
      provider(t, { catalog: [listed('eng', 'english')], tracks: { english: film('en') }, runtime: filmMinutes })
      const own = { language, releaseName: 'mine.srt', lines: film(language) }
      const movie = await resolveChoice(choice, dialogue, 'zh', undefined, 'auto', undefined, own)
      assert.deepEqual([movie.displayKind, movie.displayLanguage, movie.origin], ['source', language, 'playback'])
      assert.equal(movie.displayLines, own.lines)
      assert.deepEqual(movie.matchLines, dialogue === language ? own.lines : film('en'))
      t.mock.restoreAll()
    }
  }
})

test('one upload with empty details does not hide the other search results', async t => {
  provider(t, { runtime: filmMinutes, tracks: { 5: film('zh') }, search: lang => lang.includes('zh-cn') ?
    [restFile('zh-cn', 4, null, { comments: null, language: null, legacy_subtitle_id: null, files: [] }),
      restFile('zh-cn', 5, null, { comments: null, legacy_subtitle_id: null })] : [] })
  assert.equal((await resolveChoice(choice, 'en', 'zh')).displayKind, 'downloaded')
})
