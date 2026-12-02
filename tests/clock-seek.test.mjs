import assert from 'node:assert/strict'
import test from 'node:test'
import { parseTimecode, PlaybackClock } from '../src/clock.ts'
import { formatClock } from '../src/srt/timeline.ts'

test('timecode accepts clock displays, total minutes, plain seconds and Chinese keyboard input', () => {
  for (const seconds of [0, 1, 59, 60, 3599, 3600, 3753, 86400]) {
    assert.equal(parseTimecode(formatClock(seconds * 1000)), seconds * 1000)
  }
  assert.equal(parseTimecode(' 125 '), 125000)
  assert.equal(parseTimecode('62:33'), 3753000)
  assert.equal(parseTimecode('１：０２：３３'), 3753000)
  assert.equal(parseTimecode('1:2:3'), 3723000)
  for (const invalid of ['', ' ', '1:', ':12', '::', '1:60', '1:60:00', '1:00:60',
    '1:2:3:4', '1:000', '-1', '1e3', '1.25', '1 2:03', '9007199254741']) {
    assert.equal(parseTimecode(invalid), null, invalid)
  }
})

test('seeking replaces prior offsets and resumes immediately from paused, stopped and playing clocks', t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const clock = new PlaybackClock()
  clock.seek(30000)
  assert.ok(clock.isRunning)
  now += 750
  assert.equal(clock.elapsed(), 30750)
  clock.nudge(2000)
  clock.pause()
  now += 4000
  assert.equal(clock.elapsed(), 32750)

  clock.seek(9000)
  assert.equal(clock.isPaused, false)
  now += 1000
  assert.equal(clock.elapsed(), 10000)
  clock.seek(0)
  now += 10
  assert.equal(clock.elapsed(), 10)
  for (const invalid of [-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => clock.seek(invalid), RangeError)
  }
  assert.equal(clock.elapsed(), 10)

  clock.pause()
  clock.stop()
  clock.seek(5000)
  now += 75
  assert.equal(clock.elapsed(), 5075)
  clock.start()
  assert.equal(clock.elapsed(), 0)
})
