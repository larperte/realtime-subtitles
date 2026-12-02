// Subtitle file parsing: SRT and WebVTT.
//
// A parsed track is a sorted array of `SubLine`s. Each line carries a start/end
// time in milliseconds and its cleaned text (HTML tags stripped, newlines kept
// so a two-line cue stays two lines). The parser is deliberately tolerant: it
// accepts both SRT (comma-milliseconds, numeric index block) and WebVTT
// (dot-milliseconds, `WEBVTT` header, optional cue identifiers), and skips
// settings/NOTE/STYLE blocks.

export interface SubLine {
  /** 1-based cue index when present (SRT), else the count of parsed cues. */
  index: number
  start: number // ms
  end: number // ms
  text: string
}

export function serializeSrt(lines: SubLine[]): string {
  function timestamp(ms: number) {
    return [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60]
      .map(n => String(n).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0')
  }
  return lines.map((line, i) => `${i + 1}\r\n${timestamp(line.start)} --> ${timestamp(line.end)}\r\n${line.text.replace(/\r?\n/g, '\r\n')}`).join('\r\n\r\n') + '\r\n'
}

/** Convert `HH:MM:SS,mmm` or `HH:MM:SS.mmm` (or bare `MM:SS.mmm`) to ms. */
export function parseTimestamp(raw: string): number | null {
  const m = raw.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})$/)
  if (!m) return null
  const [, hours, minutes, seconds, millisRaw] = m
  const h = hours ? parseInt(hours, 10) : 0
  const min = parseInt(minutes, 10)
  const s = parseInt(seconds, 10)
  const ms = parseInt(millisRaw.padEnd(3, '0'), 10)
  if (Number.isNaN(h) || Number.isNaN(min) || Number.isNaN(s) || Number.isNaN(ms)) return null
  return ((h * 60 + min) * 60 + s) * 1000 + ms
}

/** Strip inline HTML markup a subtitle may carry (`<i>`, `<b>`, `<br>` → newline). */
export function stripTags(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
}

/**
 * Parse SRT or WebVTT text into a sorted list of subtitle lines.
 * Malformed blocks are skipped rather than throwing, so a partially-bad file
 * still yields the good cues.
 */
export function parseSubtitles(input: string): SubLine[] {
  const isVtt = /^\s*WEBVTT/m.test(input)
  const lines: SubLine[] = []

  // Normalize line endings, then split into blocks on one-or-more blank lines.
  const blocks = input
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)

  for (const block of blocks) {
    const rows = block.split('\n').filter(r => r.trim() !== '')
    if (rows.length < 2) continue

    // Find the timestamp row: contains ` --> `.
    let tsRowIdx = rows.findIndex(r => r.includes('-->'))
    if (tsRowIdx < 0) continue

    // In WebVTT a cue may have a leading identifier row and/or trailing
    // settings row; the timestamp row is still the `-->` row.
    const rawLeft = rows[tsRowIdx].split('-->')[0]
    const rawRight = rows[tsRowIdx].split('-->')[1]
    // VTT may append cue settings (e.g. `align:middle`) after the end
    // timestamp; take only the first whitespace-delimited token.
    const left = (rawLeft ?? '').trim().split(/\s+/)[0]
    const right = (rawRight ?? '').trim().split(/\s+/)[0]
    const start = parseTimestamp(left)
    const end = parseTimestamp(right)
    if (start === null || end === null || end <= start) continue

    const text = rows
      .slice(tsRowIdx + 1)
      .map(stripTags)
      .join('\n')
      .trim()
    if (text === '') continue

    let index = 0
    if (!isVtt && /^\d+$/.test(rows[0].trim())) index = parseInt(rows[0].trim(), 10)
    if (index === 0) index = lines.length + 1

    lines.push({ index, start, end, text })
  }

  lines.sort((a, b) => a.start - b.start)
  return lines
}
