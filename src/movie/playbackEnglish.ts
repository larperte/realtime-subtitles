import type { EvenAppBridge } from '@evenrealities/even_hub_sdk'
import { parseSubtitles, type SubLine } from '../srt/parse.ts'

export interface PlaybackEnglishTrack {
  lines: SubLine[]
  releaseName: string
  fingerprint: string
}

const maxFileBytes = 4 * 1024 * 1024
const maxCues = 12_000

// A cache identity for the actual playback timeline, independent of the filename,
// encoding and SRT cue numbering. This is not an authentication token.
function fingerprint(lines: SubLine[]): string {
  const content = JSON.stringify(lines.map(({ start, end, text }) => [start, end, text]))
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < content.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(content.charCodeAt(i))) * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, '0')
}

function validCues(lines: SubLine[]): boolean {
  return Array.isArray(lines) && lines.length > 0 && lines.length <= maxCues &&
    lines.every((line, i) => line && Number.isSafeInteger(line.start) && Number.isSafeInteger(line.end) &&
      line.start >= 0 && line.end > line.start && (i === 0 || line.start >= lines[i - 1].start) &&
      typeof line.text === 'string' && line.text.trim().length > 0 && line.text.length <= 5000)
}

function plausibleEnglish(lines: SubLine[]): boolean {
  // The user selected an English file. Reject clear script/language mismatches,
  // allowing short cues, foreign names and occasional lines in other languages.
  const text = lines.map(line => line.text).join('\n').toLowerCase()
  const latin = text.replace(/[^\p{Script=Latin}]+/gu, '').length
  const letters = text.replace(/[^\p{Letter}]+/gu, '').length
  if (!latin || latin * 2 < letters) return false
  const english = text.match(/\b(?:the|you|i|it's|we|are|what|is|this|she|he|and|your|my|they|that|don't|with|of|to|it|have)\b/g)?.length ?? 0
  const other = text.match(/\b(?:que|una|los|las|por|estoy|para|tengo|soy|je|vous|les|une|est|avec|suis|pas|ich|nicht|das|ist|sie|wir|und|sono|gli|perché|você|não)\b/gu) ?? []
  return new Set(other).size < 3 || other.length < 3 * Math.max(1, english)
}

function decodeSubtitle(bytes: ArrayBuffer): string {
  const header = new Uint8Array(bytes, 0, Math.min(2, bytes.byteLength))
  if (header[0] === 255 && header[1] === 254) return new TextDecoder('utf-16le').decode(bytes)
  if (header[0] === 254 && header[1] === 255) return new TextDecoder('utf-16be').decode(bytes)
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { return new TextDecoder('windows-1252').decode(bytes) }
}

export async function readPlaybackEnglish(file: File): Promise<PlaybackEnglishTrack> {
  if (!/\.(srt|vtt)$/i.test(file.name)) throw new Error('请选择英文 SRT 或 VTT 字幕文件。')
  if (file.size > maxFileBytes) throw new Error('字幕文件过大，请选择 4 MB 以内的 SRT 或 VTT 文件。')
  let text = decodeSubtitle(await file.arrayBuffer()).replace(/\r\n?/g, '\n')
  if (/^\s*WEBVTT/.test(text)) {
    text = text.split(/\n\s*\n/).filter(block => !/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(block.trimStart())).join('\n\n')
  }
  const lines = parseSubtitles(text)
  const timings = text.match(/^(?:\s*\d[^\n]*?-->[^\n]*|[^\n]*?-->\s*\d[^\n]*)$/gm)?.length ?? 0
  if (lines.length !== timings || !validCues(lines)) throw new Error('无法完整读取字幕，请检查文件中的时间码和对白。')
  if (!plausibleEnglish(lines)) throw new Error('这个文件不像英文字幕，请选择片源的英文字幕轨。')
  return { lines, releaseName: file.name, fingerprint: fingerprint(lines) }
}

interface StoredTrack {
  revision: number
  track: PlaybackEnglishTrack | null
}

function storageKey(filmId: string, editionKey: string) {
  return 'playback-english/' + encodeURIComponent(filmId) + '/' + encodeURIComponent(editionKey)
}

function parseRecord(raw: string | null): StoredTrack | null {
  if (!raw) return null
  try {
    const record = JSON.parse(raw)
    return record && Number.isSafeInteger(record.revision) && record.revision >= 0 && 'track' in record ? record : null
  } catch { return null }
}

async function latestRecord(bridge: EvenAppBridge, key: string): Promise<StoredTrack | null> {
  let web: StoredTrack | null = null
  try { web = parseRecord(localStorage.getItem('webview/' + key)) } catch { /* The WebView store is optional. */ }
  let native: StoredTrack | null = null
  try { native = parseRecord(await bridge.getLocalStorage(key)) } catch { /* Read the WebView copy. */ }
  return native && (!web || native.revision >= web.revision) ? native : web
}

const writes = new Map<string, Promise<boolean>>()

export async function loadPlaybackEnglish(bridge: EvenAppBridge, filmId: string, editionKey: string): Promise<PlaybackEnglishTrack | null> {
  const key = storageKey(filmId, editionKey)
  await writes.get(key)
  const track = (await latestRecord(bridge, key))?.track
  if (!track || !validCues(track.lines) || typeof track.releaseName !== 'string' || !track.releaseName ||
      track.fingerprint !== fingerprint(track.lines)) return null
  return track
}

export function savePlaybackEnglish(bridge: EvenAppBridge, filmId: string, editionKey: string, track: PlaybackEnglishTrack | null): Promise<boolean> {
  const key = storageKey(filmId, editionKey)
  async function write() {
    // Keep a small, newer tombstone on clear. An unavailable store can still
    // contain an old track when the app is next opened.
    const previous = await latestRecord(bridge, key)
    const revision = Math.max(Date.now(), (previous?.revision ?? 0) + 1)
    const raw = JSON.stringify({ revision, track })
    let webSaved = false
    try { localStorage.setItem('webview/' + key, raw); webSaved = true } catch { /* Try native storage. */ }
    try { return Boolean(await bridge.setLocalStorage(key, raw)) || webSaved } catch { return webSaved }
  }
  const pending = Promise.resolve(writes.get(key)).then(async () => {
    if (globalThis.navigator?.locks) return await navigator.locks.request(key, write)
    return write()
  }).catch(() => false)
  writes.set(key, pending)
  void pending.then(() => { if (writes.get(key) === pending) writes.delete(key) })
  return pending
}
