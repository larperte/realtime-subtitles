import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer } from 'vite'

let vite, captureDialogue
before(async () => {
  vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false }, logLevel: 'silent' })
  ;({ captureDialogue } = await vite.ssrLoadModule('/src/asr/capture.ts'))
  globalThis.window = globalThis
})
after(async () => { delete globalThis.window; await vite?.close() })

// Each block is 20 ms of mono PCM16. Vary the level by syllable, including the
// unvoiced gaps, and keep the original samples for a waveform comparison.
function phrase(level) {
  return Array.from({ length: 160 }, (_, i) => level * [0.25, 0.6, 1, 0.55, 0.3, 0.12, 0.1, 0][Math.floor(i / 3) % 8])
}

async function record(levels, waveform) {
  let listener, elapsed = 0
  const bridge = { onEvenHubEvent(fn) { listener = fn; return () => { listener = undefined } } }
  const clock = { elapsed: () => elapsed, isPaused: false }
  const result = captureDialogue(bridge, clock, new AbortController().signal, () => {})
  const samples = []
  for (const level of levels) {
    if (!listener) break
    const block = Int16Array.from({ length: 320 }, (_, n) => Math.round(waveform(level, n)))
    samples.push(...block)
    elapsed += 20
    listener({ audioEvent: { audioPcm: new Uint8Array(block.buffer) } })
  }
  assert.equal(listener, undefined, 'The capture should complete with the supplied PCM')
  return { result: await result, samples }
}
const quiet = count => Array(count).fill(0)
const wave = (level, sample) => level * Math.sin(2 * Math.PI * 200 * sample / 16000)

test('clear quiet dialogue below the old 64-RMS gate is retained, amplified and correctly timestamped', async () => {
  for (const volume of [32, 72, 1500]) {
    const { result, samples } = await record([...quiet(53), ...phrase(volume), ...quiet(600)], wave)
    assert.ok(result.audio, 'No uploadable capture at source amplitude ' + volume)
    assert.equal(result.lowVolume, volume !== 1500)
    const output = new Int16Array(result.audio.bytes.buffer)
    const outputStart = samples.length - output.length
    assert.ok(outputStart >= 0 && outputStart < 53 * 320)
    const original = samples.slice(outputStart)
    const originalPeak = Math.max(...original)
    const gain = Math.max(...output) / originalPeak
    if (volume <= 72) assert.ok(gain > 8, 'Weak samples should reach ASR well above the input level')
    for (let i = 0; i < output.length; i++) assert.ok(Math.abs(output[i] - gain * original[i]) <= 1)
    assert.ok(Math.abs(result.audio.playbackAtWord(510) - (outputStart / 16 + 510)) < 1)
  }
})

test('silence, DC and below-floor sound stay off the network; a loud isolated knock is distinguishable', async () => {
  for (const [levels, generator, lowVolume] of [
    [quiet(600), wave, true],
    [quiet(600), () => 700, true],
    [Array(600).fill(5), wave, true],
    [[2300, ...quiet(600)], wave, true],
    [[...quiet(40), ...Array(3).fill(2300), ...quiet(600)], wave, false],
    [[...Array(3).fill(2300), ...phrase(6), ...quiet(600)], wave, true],
  ]) {
    const { result } = await record(levels, generator)
    assert.equal(result.receivedAudio, true)
    assert.equal(result.audio, undefined)
    assert.equal(result.lowVolume, lowVolume)
  }
})

test('a steady quiet motor stays off the network while a distinctive phrase after it can still open capture', async () => {
  const motor = Array(220).fill(130) // 4.4 seconds of background before the first syllable
  const withVoice = [...motor, ...phrase(390), ...quiet(600)]
  const motorOrVoice = (level, n) => level === 130
    ? level * Math.sin(2 * Math.PI * 300 * n / 16000)
    : wave(level, n)
  const background = await record([...motor, ...Array(400).fill(130)], motorOrVoice)
  assert.equal(background.result.audio, undefined)
  assert.equal(background.result.receivedMs, 12000)
  const { result, samples } = await record(withVoice, motorOrVoice)
  assert.ok(result.audio)
  const startMs = (samples.length - result.audio.bytes.length / 2) / 16
  assert.ok(startMs >= 4000 && startMs <= 4400, 'Clip start was ' + startMs)
  assert.equal(result.audio.playbackAtWord(4400 - startMs), 4400)
})
