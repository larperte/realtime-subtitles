import assert from 'node:assert/strict'
import test from 'node:test'
import { getTextWidth, measureTextWrap } from '@evenrealities/pretext'
import { wrapSubtitle, wrapSubtitleRows } from '../src/subtitles.ts'

const viewportWidth = 560

function verifyRow(row, expectedText) {
  const content = row.replace(/^\u00a0+/, '')
  assert.equal(content, expectedText)
  const advance = getTextWidth(row)
  const left = advance - getTextWidth(content)
  const right = viewportWidth - advance
  assert.ok(right >= 0 && left >= 0)
  assert.ok(Math.abs(left - right) <= 5, `Margins were ${left} and ${right} px`)
  // The firmware's line layout strips ordinary leading spaces. Verify the
  // chosen indentation survives wrapping and doesn't introduce an extra row.
  assert.deepEqual(measureTextWrap(row, viewportWidth).lineWidths, [advance])
}

test('G2 centers single and bilingual cue rows independently by measured glyph width', () => {
  for (const rows of [
    ['你好'], ['Short caption'], ['中英字幕', 'A much longer answer for the second line'],
    ['在车站等我。', '駅で待っていて。'], ['在车站等我。', '기차역에서 기다려 줘.'],
  ]) {
    const lines = wrapSubtitleRows(rows).split('\n')
    assert.equal(lines.length, rows.length)
    lines.forEach((line, i) => verifyRow(line, rows[i]))
  }
})

test('G2 centers both wrapped lines after truncation and leaves subtitle gaps empty', () => {
  const source = '在车站等我。'.repeat(11)
  const wrapped = wrapSubtitle(source).split('\n')
  assert.equal(wrapped.length, 2)
  assert.match(wrapped[1], /…$/)
  wrapSubtitleRows([source]).split('\n').forEach((line, i) => verifyRow(line, wrapped[i]))
  assert.equal(wrapSubtitleRows([]), '')
  assert.equal(wrapSubtitleRows(['']), '')
})
