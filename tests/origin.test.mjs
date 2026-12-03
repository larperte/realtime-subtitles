import assert from 'node:assert/strict'
import test from 'node:test'
import { namesOnePart, uploadOrigin } from '../src/movie/origin.ts'

test('upload notes separate official captions, machine translation and ordinary uploads', () => {
  const tier = facts => uploadOrigin(facts).tier
  for (const comments of ['retail subs compatible with WEB-DL, not AI-generated or transcribed', 'HI Removed - Official Subtitle.', '官方字幕']) {
    assert.deepEqual(uploadOrigin({ comments }), { tier: 2, machine: false }, comments)
  }
  assert.equal(tier({ hearingImpaired: true }), 2)
  assert.equal(tier({ filename: 'Film.2020.SDH.srt' }), 2)
  assert.equal(tier({ release: 'Film.2022.WEBRip.Netflix.en[cc]' }), 2)
  assert.equal(tier({ trusted: true }), 1)
  assert.equal(tier({ release: 'The.Film.2023.1080p.WEB-DL' }), 0)
  for (const comments of ['Unofficial', 'Not official, fixed by me', 'English (no SDH) subtitles', '非官方']) assert.equal(tier({ comments }), 0, comments)
  assert.equal(tier({ comments: 'Transcribed by ear', hearingImpaired: true }), 0)
  assert.equal(tier({ filename: 'Film.WEB-DL.Dream_[ENG][JPN]_V2_Final2.srt', comments: '変更点です。', hearingImpaired: true }), 0)
  assert.equal(tier({ release: 'Film.V2.BluRay', comments: 'Retail' }), 2)
  for (const facts of [{ aiTranslated: true }, { machineTranslated: true }, { comments: 'AI-generated subs' }, { comments: 'machine translation' },
    { comments: 'made with Whisper' }, { release: 'Film.机翻' }]) assert.equal(uploadOrigin(facts).machine, true, JSON.stringify(facts))
  for (const release of ['A.I.Artificial.Intelligence.2001.BluRay', 'Generation Kill']) assert.equal(uploadOrigin({ release }).machine, false, release)
})

test('file names that hold one disc of a film are recognised', () => {
  for (const name of ['The Bourne Identity CD1 CHT.srt', 'film.cd2.srt', 'Film_Disc1_eng', 'Film 1of2', 'DVDRip.DivX-MANiCiNE.CD1.ENGLISH']) assert.equal(namesOnePart(name), true, name)
  for (const name of ['Dune.Part.Two.2024', 'Film.CD1+CD2.srt', 'Film 1968 ACD10', '12 Years a Slave', 'One of Us 2017']) assert.equal(namesOnePart(name), false, name)
})
