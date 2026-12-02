import assert from 'node:assert/strict'
import test from 'node:test'
import { findCalibrationPosition } from '../src/srt/match.ts'

const scene = 2_400_000
const cue = (start, text) => ({ start, end: start + 2000, text })
const locate = (lines, speech, center = 0) => findCalibrationPosition(lines, speech, center, 90_000)

for (const [language, sample] of Object.entries({
  Japanese: {
    whole: '赤い傘は駅の改札に置いてきた。',
    speech: '赤い傘は、駅の改札に置いてきた',
    partial: '駅の改札に置いてきた',
    split: ['あのね、青い切符を', '明日の朝に渡して。お願い。'],
    across: '青い切符を明日の朝に渡して',
    repeatedEdges: ['駅へ戻って、駅員さんに', '赤い傘を渡して。明日も来て。', '駅員さんに赤い傘を渡して'],
    misheard: '赤い傘は駅の改札においてきた',
    short: 'そうだね',
    other: '壊れた自転車を橋の下で見つけた',
  },
  Korean: {
    whole: '빨간 우산을 기차역 입구에 두고 왔어요.',
    speech: '빨간우산을 기차역입구에 두고왔어요!',
    partial: '기차역입구에 두고 왔어요',
    split: ['잠깐만, 파란 기차표를', '내일 아침에 건네주세요. 부탁해요.'],
    across: '파란기차표를 내일아침에 건네 주세요',
    repeatedEdges: ['문을 닫고 문 앞에서', '기다릴게요. 여기서 만나요.', '문 앞에서 기다릴게요'],
    misheard: '빨간 우산은 기차역 입구에 두고 왔어요',
    short: '네 그래요',
    other: '고장 난 자전거를 다리 밑에서 발견했어요',
  },
})) {
  test(language + ' aligns a distinct complete or partial line despite punctuation or spacing', () => {
    const lines = [cue(1000, sample.other), cue(scene, sample.whole)]
    assert.equal(locate(lines, sample.speech), scene)
    assert.equal(locate(lines, sample.partial), scene)
    assert.equal(locate(lines, sample.misheard), scene)
  })

  test(language + ' handles recurring boundary characters within the same two cue lines', () => {
    const [first, last, heard] = sample.repeatedEdges
    assert.equal(locate([cue(scene, first), cue(scene + 2200, last)], heard), scene)
  })

  test(language + ' anchors a sample spanning parts of two cues at the first cue', () => {
    const lines = [cue(5000, sample.other), cue(scene, sample.split[0]), cue(scene + 2200, sample.split[1])]
    assert.equal(locate(lines, sample.across), scene)
    assert.equal(locate([lines[1], cue(scene + 30_000, sample.split[1])], sample.across), null)
  })

  test(language + ' rejects short, unrelated and repeated lines including ties inside the search window', () => {
    const lines = [cue(scene, sample.whole), cue(scene + 40_000, sample.whole)]
    assert.equal(locate(lines, sample.speech), null)
    assert.equal(locate(lines, sample.speech, scene), null)
    assert.equal(locate(lines, sample.other, scene), null)
    assert.equal(locate([cue(scene, sample.short)], sample.short), null)
  })
}
