import { serviceFetch } from '../service'
import { BETA_ACCESS, TRANSLATION_ENDPOINT } from '../config'
import type { SubLine } from '../srt/parse'

// Ask the running service so adding a Console key also enables existing builds.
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

/** Translate the complete file. The SRT clock and cue IDs remain local. */
export async function translateTrack(title: string, lines: SubLine[], signal?: AbortSignal): Promise<SubLine[]> {
  const res = await serviceFetch(TRANSLATION_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, cues: lines.map(({ start, end, text }) => ({ start, end, text })) }),
    signal,
  })
  if (!res.ok) throw new Error(`Claude translation HTTP ${res.status}`)
  const body = await res.json()
  const translations = body?.translations
  if (!Array.isArray(translations) || translations.length !== lines.length ||
      !translations.every(text => typeof text === 'string' && text.trim())) throw new Error('Incomplete subtitle translation')
  return lines.map((line, i) => ({ ...line, text: translations[i].trim() }))
}
