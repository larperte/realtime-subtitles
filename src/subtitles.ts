// Subtitle layout: wrap a line of text to the G2 canvas using pixel-accurate
// glyph widths (via @evenrealities/pretext, which mirrors LVGL's rendering),
// capped at two lines — the subtitle convention. Anything that doesn't fit is
// truncated with an ellipsis rather than overflowing the 576 px frame.

import { getTextWidth } from '@evenrealities/pretext'

// Full canvas is 576 px wide. Subtract horizontal padding on both sides.
const CANVAS_W = 576
const PAD = 8
const MAX_LINES = 2
const MAX_WIDTH = CANVAS_W - PAD * 2 // 560
// The G2 ignores leading ASCII spaces when laying out a line. Its nonbreaking
// space has a measured advance and stays visible to the layout engine.
const INDENT_SPACE = '\u00a0'
const INDENT_WIDTH = getTextWidth(INDENT_SPACE)

/** Keep one entry per language, including when a downloaded cue already includes the original. */
export function subtitleRows(display: string, original: string, bilingual: boolean): string[] {
  if (!display) return bilingual && original ? [original] : []
  if (!original) return [display]
  const normalize = (text: string) => text.replace(/\s+/g, ' ').trim()
  const source = normalize(original)
  if (normalize(display) === source) return [display]
  const rows = display.split('\n')
  // Many bilingual SRTs place the original before or after the translation.
  let target = display
  for (let i = 1; i < rows.length; i++) {
    const first = rows.slice(0, i).join('\n')
    const rest = rows.slice(i).join('\n')
    if (normalize(first) === source) {
      target = rest
      break
    }
    if (normalize(rest) === source) {
      target = first
      break
    }
  }
  return bilingual ? [target, original] : [target]
}

export function wrapSubtitleRows(rows: string[]): string {
  const linesPerLanguage = rows.length === 2 ? 1 : MAX_LINES
  const wrapped = rows.map(row => wrapSubtitle(row, MAX_WIDTH, linesPerLanguage)).join('\n')
  return wrapped.split('\n').map(line => {
    if (!line) return ''
    const indent = Math.max(0, Math.round((MAX_WIDTH - getTextWidth(line)) / (2 * INDENT_WIDTH)))
    return INDENT_SPACE.repeat(indent) + line
  }).join('\n')
}

/** Is this code point a CJK character (breakable between any two of them)? */
function isCjk(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) || // CJK Unified
    (cp >= 0x3400 && cp <= 0x4dbf) || // CJK Extension A
    (cp >= 0x3000 && cp <= 0x303f) || // CJK punctuation
    (cp >= 0xff00 && cp <= 0xffef) // fullwidth forms
  )
}

/**
 * Wrap `text` into at most `maxLines` lines, each no wider than `maxWidth` px.
 * Breaks happen at word boundaries for Latin text and between any CJK
 * characters. If the text can't fit in `maxLines`, the last line is truncated
 * with an ellipsis.
 */
export function wrapSubtitle(text: string, maxWidth: number = MAX_WIDTH, maxLines: number = MAX_LINES): string {
  const trimmed = (text ?? '').trim().replace(/\s+/g, ' ')
  if (trimmed === '') return ''
  if (getTextWidth(trimmed) <= maxWidth) return trimmed

  // Greedy fill of lines.
  const lines: string[] = []
  let line = ''
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    const cp = trimmed.codePointAt(i)!
    const candidate = line + ch
    if (getTextWidth(candidate) <= maxWidth) {
      line = candidate
      continue
    }
    // Can't fit this char. Decide where to break.
    // For a space, break before it (drop the space onto the next line as a lead).
    // For CJK, break right here. Otherwise break at the last space if any.
    if (ch === ' ') {
      lines.push(line)
      line = ''
      continue
    }
    if (isCjk(cp)) {
      lines.push(line)
      line = ch
      continue
    }
    // Latin word: look back for a space to break at.
    const lastSpace = line.lastIndexOf(' ')
    if (lastSpace >= 0) {
      lines.push(line.slice(0, lastSpace))
      line = line.slice(lastSpace + 1) + ch
    } else {
      // A single word wider than the budget — force-break the char.
      lines.push(line)
      line = ch
    }
    if (lines.length > maxLines) break
  }
  if (line !== '' && lines.length <= maxLines) lines.push(line)

  // We have more lines than allowed → collapse the tail into the last line with ellipsis.
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines)
    const lastIdx = kept.length - 1
    const suffix = '…'
    let last = kept[lastIdx]
    // Trim characters until the line + ellipsis fits.
    while (last.length > 0 && getTextWidth(last + suffix) > maxWidth) {
      last = last.slice(0, -1)
    }
    kept[lastIdx] = (last + suffix).trimEnd()
    return kept.join('\n')
  }
  return lines.join('\n')
}
