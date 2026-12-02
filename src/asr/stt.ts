// The calibration button supplies a single short 16 kHz mono PCM recording.
import { serviceFetch } from '../service'
import { getViteEnv, STT_ENDPOINT } from '../config'

const model = getViteEnv('VITE_STT_MODEL', 'nova-3')
const defaultLanguage = getViteEnv('VITE_STT_LANGUAGE', 'en')
export class SpeechHttpError extends Error {
  constructor(readonly status: number) { super(`Speech service HTTP ${status}`) }
}

export async function transcribePcm(bytes: Uint8Array, signal?: AbortSignal, language = defaultLanguage): Promise<{ text: string; firstWordMs?: number; confidence?: number }> {
  if (bytes.byteLength === 0) return { text: '' }
  const wav = pcmToWav(bytes)
  const url =
    `${STT_ENDPOINT}?model=${encodeURIComponent(model)}` +
    `&language=${encodeURIComponent(language)}` +
    `&encoding=linear16&sample_rate=16000&channels=1` +
    `&smart_format=true&punctuate=true`
  const res = await serviceFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav' },
    body: wav as unknown as BodyInit,
    signal,
  })
  if (!res.ok) {
    throw new SpeechHttpError(res.status)
  }
  const json = (await res.json()) as {
    results?: { channels?: { alternatives?: { transcript?: string; confidence?: number; words?: { start?: number }[] }[] }[] }
  }
  const alternative = json.results?.channels?.[0]?.alternatives?.[0]
  const start = alternative?.words?.[0]?.start
  const confidence = alternative?.confidence
  return {
    text: alternative?.transcript?.trim() ?? '',
    firstWordMs: typeof start === 'number' ? start * 1000 : undefined,
    confidence: typeof confidence === 'number' && confidence >= 0 && confidence <= 1 ? confidence : undefined,
  }
}

/** Build a 16 kHz mono 16-bit WAV from raw s16le PCM. */
function pcmToWav(pcm: Uint8Array): Uint8Array {
  const sampleRate = 16_000
  const numChannels = 1
  const bitsPerSample = 16
  const byteRate = sampleRate * numChannels * (bitsPerSample / 8)
  const blockAlign = numChannels * (bitsPerSample / 8)
  const dataSize = pcm.byteLength
  const headerSize = 44
  const out = new Uint8Array(headerSize + dataSize)
  const view = new DataView(out.buffer)

  view.setUint32(0, 0x46464952, true) // "RIFF"
  view.setUint32(4, 36 + dataSize, true)
  view.setUint32(8, 0x45564157, true) // "WAVE"
  view.setUint32(12, 0x20746d66, true) // "fmt "
  view.setUint32(16, 16, true) // fmt chunk size
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, numChannels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, bitsPerSample, true)
  view.setUint32(36, 0x61746164, true) // "data"
  view.setUint32(40, dataSize, true)
  out.set(pcm, headerSize)
  return out
}
