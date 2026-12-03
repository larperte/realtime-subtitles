import { serviceFetch } from '../service'
import { BETA_ACCESS, TRANSLATION_ENDPOINT } from '../config'
import type { SubLine } from '../srt/parse'

// Ask the running service so adding a provider key also enables existing builds.
export async function translationConfigured(): Promise<boolean> {
  try {
    const res = await serviceFetch(TRANSLATION_ENDPOINT, {
      cache: 'no-store', signal: AbortSignal.timeout(BETA_ACCESS ? 10000 : 2500),
    })
    return res.ok && (await res.json())?.configured === true
  } catch {
    return false
  }
}

// Translate the next few lines before anything else when the viewer is here.
const LOOKAHEAD = 10
const MAX_DROPS = 2
const RETRY_MS = 1000

/** The connection ended early. The service keeps its work, so asking again continues it. */
class DroppedError extends Error {}

/** Read a reply as it arrives, one line of JSON at a time. */
async function* jsonLines(res: Response): AsyncGenerator<any> {
  const decoder = new TextDecoder()
  const reader = res.body?.getReader?.()
  let pending = ''
  for (let finished = false; !finished;) {
    if (reader) {
      const { done, value } = await reader.read()
      finished = done
      pending += decoder.decode(value, { stream: !done })
    } else {
      pending = await res.text()
      finished = true
    }
    const lines = pending.split('\n')
    pending = lines.pop()!
    for (const line of lines) yield JSON.parse(line)
  }
}

export interface TrackTranslation {
  /** Translate the lines from this index first, if they are not ready. */
  focus: (index: number) => void
  done: Promise<SubLine[]>
}

/**
 * Translate the complete file, starting at the line `at`. Each piece is handed
 * to `onPiece` when it is ready. The SRT clock and cue IDs remain local.
 */
export function translateTrack(title: string, lines: SubLine[], at: number,
  onPiece: (first: number, texts: string[]) => void, signal: AbortSignal): TrackTranslation {
  const cues = lines.map(({ start, end, text }) => ({ start, end, text }))
  const texts: string[] = lines.map(() => '')
  let position = at
  let connection = new AbortController()

  function accept(first: unknown, piece: unknown) {
    if (typeof first !== 'number' || !Number.isSafeInteger(first) || first < 0 || !Array.isArray(piece) ||
        first + piece.length > lines.length || !piece.every(text => typeof text === 'string' && text.trim())) {
      throw new Error('Invalid subtitle translation')
    }
    piece.forEach((text: string, n) => { texts[first + n] ||= text.trim() })
    onPiece(first, texts.slice(first, first + piece.length))
  }

  async function receive(link: AbortSignal) {
    const res = await serviceFetch(TRANSLATION_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, cues, at: position }),
      signal: link,
    })
    if (!res.ok) throw new Error(`Translation HTTP ${res.status}`)
    // A service from before this version answers once, with the whole film.
    if (!res.headers.get('content-type')?.startsWith('application/x-ndjson')) {
      const translations = (await res.json())?.translations
      if (!Array.isArray(translations) || translations.length !== lines.length) throw new Error('Incomplete subtitle translation')
      accept(0, translations)
      return
    }
    for await (const line of jsonLines(res)) {
      if (line.error) throw new Error(`Translation ${line.error}`)
      if (line.done) return
      accept(line.first, line.texts)
    }
    throw new DroppedError()
  }

  async function run() {
    for (let drops = 0; ;) {
      const link = connection.signal
      try {
        await receive(link)
        if (!texts.every(Boolean)) throw new Error('Incomplete subtitle translation')
        return lines.map((line, i) => ({ ...line, text: texts[i] }))
      } catch (error) {
        signal.throwIfAborted()
        // A jump in the film closes the connection on purpose and asks again.
        if (link.aborted) continue
        // The browser reports a lost network as a TypeError.
        if (!(error instanceof DroppedError || error instanceof TypeError) || ++drops > MAX_DROPS) throw error
        await new Promise(resolve => setTimeout(resolve, RETRY_MS))
        signal.throwIfAborted()
      }
    }
  }

  function focus(index: number) {
    if (signal.aborted || index === position) return
    const ahead = texts.slice(index, index + LOOKAHEAD)
    const asked = index > position && index < position + LOOKAHEAD
    if (asked || ahead.every(Boolean)) return
    position = index
    const previous = connection
    connection = new AbortController()
    previous.abort()
  }

  signal.addEventListener('abort', () => connection.abort(), { once: true })
  return { focus, done: run() }
}
