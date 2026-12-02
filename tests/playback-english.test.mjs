import assert from 'node:assert/strict'
import test from 'node:test'
import { readPlaybackEnglish, loadPlaybackEnglish, savePlaybackEnglish } from '../src/movie/playbackEnglish.ts'

const first = '1\n00:00:02,400 --> 00:00:04,000\n<i>Where are we?</i>\n'
const subtitle = (text, name = 'Cinema.en.srt') => new File([text], name)
const english = () => readPlaybackEnglish(subtitle(first))

test('SRT, UTF-16 SRT, and VTT preserve the exact cues and share a content fingerprint', async () => {
  const srt = await english()
  const utf16 = await readPlaybackEnglish(subtitle(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(first, 'utf16le')])))
  const vtt = await readPlaybackEnglish(subtitle('WEBVTT\n\nNOTE comment with a fake timestamp\n00:00:00.000 --> 00:00:01.000\n\ncue-a\n00:02.400 --> 00:04.000 align:middle\nWhere are we?\n', 'Theatrical.VTT'))
  assert.equal(srt.releaseName, 'Cinema.en.srt')
  assert.deepEqual(srt.lines, [{ index: 1, start: 2400, end: 4000, text: 'Where are we?' }])
  assert.deepEqual(vtt.lines, srt.lines)
  assert.equal(vtt.fingerprint, srt.fingerprint)
  assert.equal(utf16.fingerprint, srt.fingerprint)
  for (const changed of [first.replace('400', '401'), first.replace('Where', 'How')]) {
    assert.notEqual((await readPlaybackEnglish(subtitle(changed))).fingerprint, srt.fingerprint)
  }
})

test('rejects unsupported, oversized, unreadable, incomplete, and clearly non-English tracks', async () => {
  for (const file of [subtitle(first, 'movie.mkv'), subtitle(new Uint8Array(4 * 1024 * 1024 + 1)),
    subtitle('There are no timed cues.'), subtitle(first + '\n2\n00:01:00,000 --> invalid\nLater.'),
    ...['시계가 어디에 있어요?', '時間はどうですか？', '现在几点了？', 'Je suis avec vous.'].map(
      foreign => subtitle(first.replace('Where are we?', foreign)))]) {
    await assert.rejects(() => readPlaybackEnglish(file))
  }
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
  const save = track => savePlaybackEnglish(bridge, 'tt123', 'theatrical', track)
  const load = () => loadPlaybackEnglish(bridge, 'tt123', 'theatrical')
  assert.equal(await save(track), true)
  assert.deepEqual(await load(), track)
  assert.equal(await loadPlaybackEnglish(bridge, 'tt123', 'extended'), null)
  assert.equal(await loadPlaybackEnglish(bridge, 'tt456', 'theatrical'), null)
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
  const second = await readPlaybackEnglish(subtitle(first.replace('Where', 'Who')))
  const save = track => savePlaybackEnglish(bridge, 'tt123', 'auto', track)
  const load = () => loadPlaybackEnglish(bridge, 'tt123', 'auto')
  const pending = [save(track), save(second), load()]
  assert.deepEqual(await Promise.all(pending), [true, true, second])
  assert.deepEqual(await Promise.all([save(track), save(null), load()]), [true, true, null])
})
