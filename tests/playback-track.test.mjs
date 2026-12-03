import assert from 'node:assert/strict'
import test from 'node:test'
import { readPlaybackTrack, loadPlaybackTrack, savePlaybackTrack } from '../src/movie/playbackTrack.ts'

const first = '1\n00:00:02,400 --> 00:00:04,000\n<i>Where are we?</i>\n'
const subtitle = (text, name = 'Cinema.en.srt') => new File([text], name)
const subtitleOf = text => first.replace('<i>Where are we?</i>', text)
const english = () => readPlaybackTrack(subtitle(first))

test('SRT, UTF-16 SRT, and VTT preserve the exact cues and share a content fingerprint', async () => {
  const srt = await english()
  const utf16 = await readPlaybackTrack(subtitle(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(first, 'utf16le')])))
  const vtt = await readPlaybackTrack(subtitle('WEBVTT\n\nNOTE comment with a fake timestamp\n00:00:00.000 --> 00:00:01.000\n\ncue-a\n00:02.400 --> 00:04.000 align:middle\nWhere are we?\n', 'Theatrical.VTT'))
  assert.equal(srt.releaseName, 'Cinema.en.srt')
  assert.deepEqual(srt.lines, [{ index: 1, start: 2400, end: 4000, text: 'Where are we?' }])
  assert.deepEqual(vtt.lines, srt.lines)
  assert.equal(vtt.fingerprint, srt.fingerprint)
  assert.equal(utf16.fingerprint, srt.fingerprint)
  for (const changed of [first.replace('400', '401'), first.replace('Where', 'How')]) {
    assert.notEqual((await readPlaybackTrack(subtitle(changed))).fingerprint, srt.fingerprint)
  }
})

test('rejects unsupported, oversized, unreadable and incomplete files, and Chinese or other languages', async () => {
  for (const file of [subtitle(first, 'movie.mkv'), subtitle(new Uint8Array(4 * 1024 * 1024 + 1)),
    subtitle('There are no timed cues.'), subtitle(first + '\n2\n00:01:00,000 --> invalid\nLater.'),
    ...['现在几点了？', '现在几点了？ What time is it now?', 'Je suis avec vous.'].map(
      foreign => subtitle(first.replace('Where are we?', foreign)))]) {
    await assert.rejects(() => readPlaybackTrack(file))
  }
})

test('Japanese and Korean originals are recognised in UTF-8 and in older encodings', async () => {
  const japanese = subtitleOf('どこですか'), korean = subtitleOf('어디예요')
  assert.equal((await english()).language, 'en')
  assert.equal((await readPlaybackTrack(subtitle(japanese))).language, 'ja')
  assert.equal((await readPlaybackTrack(subtitle(korean))).language, 'ko')
  const bytes = (text, codes) => Buffer.concat(subtitleOf(text).split(text).flatMap((part, i) => i ? [Buffer.from(codes), Buffer.from(part)] : [Buffer.from(part)]))
  const sjis = await readPlaybackTrack(subtitle(bytes('どこですか', [0x82, 0xc7, 0x82, 0xb1, 0x82, 0xc5, 0x82, 0xb7, 0x82, 0xa9])))
  assert.deepEqual([sjis.language, sjis.lines[0].text], ['ja', 'どこですか'])
  const euckr = await readPlaybackTrack(subtitle(bytes('어디', [0xbe, 0xee, 0xb5, 0xf0])))
  assert.deepEqual([euckr.language, euckr.lines[0].text], ['ko', '어디'])
  const western = await readPlaybackTrack(subtitle(bytes('XX', [0x57, 0x65, 0x92, 0x72, 0x65, 0x20, 0x61, 0x74, 0x20, 0x63, 0x61, 0x66, 0xe9, 0x73])))
  assert.deepEqual([western.language, western.lines[0].text], ['en', 'We’re at cafés'])
})

function storage(t) {
  const local = new Map(), native = new Map()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const state = {
    denyWeb: false, denyNative: false,
    bridge: {
      async getLocalStorage(key) { return native.get(key) || '' },
      async setLocalStorage(key, value) {
        if (state.denyNative) return false
        await new Promise(resolve => setTimeout(resolve, 2))
        native.set(key, value)
        return true
      },
    },
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem(key) { return local.get(key) ?? null },
    setItem(key, value) { if (state.denyWeb) throw Error('Quota'); local.set(key, value) },
  } })
  t.after(() => original ? Object.defineProperty(globalThis, 'localStorage', original) : Reflect.deleteProperty(globalThis, 'localStorage'))
  return state
}

test('reload honors latest track or clear when alternating between failed stores', async t => {
  const state = storage(t), { bridge } = state
  const track = await english()
  const save = track => savePlaybackTrack(bridge, 'tt123', 'theatrical', track)
  const load = () => loadPlaybackTrack(bridge, 'tt123', 'theatrical')
  assert.equal(await save(track), true)
  assert.deepEqual(await load(), track)
  assert.equal(await loadPlaybackTrack(bridge, 'tt123', 'extended'), null)
  assert.equal(await loadPlaybackTrack(bridge, 'tt456', 'theatrical'), null)
  state.denyNative = true
  assert.equal(await save(null), true)
  assert.equal(await load(), null)
  state.denyNative = false
  state.denyWeb = true
  assert.equal(await save(track), true)
  assert.deepEqual(await load(), track)
  state.denyNative = true
  assert.equal(await save(null), false)
  assert.deepEqual(await load(), track)
})

test('import, replace, and clear resolve in submission order across immediate reads', async t => {
  const { bridge } = storage(t)
  const track = await english()
  const second = await readPlaybackTrack(subtitle(first.replace('Where', 'Who')))
  const save = track => savePlaybackTrack(bridge, 'tt123', 'auto', track)
  const load = () => loadPlaybackTrack(bridge, 'tt123', 'auto')
  const pending = [save(track), save(second), load()]
  assert.deepEqual(await Promise.all(pending), [true, true, second])
  assert.deepEqual(await Promise.all([save(track), save(null), load()]), [true, true, null])
})
