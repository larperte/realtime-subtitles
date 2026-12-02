import assert from 'node:assert/strict'
import test from 'node:test'
import { releaseCut } from '../src/movie/editions.ts'

test('read cut labels in upload names and filenames in English and Chinese', () => {
  for (const [text, cut] of [
    ["Film.2009.Director’s.Cut.720p", 'director'], ['Film.DIRECTORS_CUT', 'director'],
    ['导演剪辑版', 'director'], ['導演剪輯版', 'director'], ['Theatrical Cut', 'theatrical'],
    ['院線版', 'theatrical'], ['公映版', 'theatrical'], ['Film.Extended.1080p', 'extended'],
    ['加長版', 'extended'], ['加长版', 'extended'],
  ]) {
    assert.equal(releaseCut(text), cut)
    assert.equal(releaseCut('Movie.1080p', text), cut)
  }
})

test('negative, ambiguous, unknown and unrelated metadata cannot identify a named cut', () => {
  for (const [release, filename, title, cut] of [
    ['Film (Not Extended)', '', '', 'nonextended'], ['不是加长版', '', '', 'nonextended'],
    ['Not Extended', 'Film.extended.1080p.eng', '', 'conflict'],
    ['Theatrical Cut + Extended Cut', '', '', 'conflict'],
    ['Non-Theatrical', '', '', 'unknown'], ['Not Director’s Cut.Extended', '', '', 'extended'],
    ['Unrated', '', '', 'other'], ['Uncut.BluRay.SDH', '', '', 'other'],
    ['DC', '', '', 'unknown'], ['Director Ron Howard', '', '', 'unknown'],
    ['The.Extended.Family.2024.1080p', '', 'The Extended Family', 'unknown'],
    ['Director.Edition', '', 'It', 'director'], ['R3DVD', '', '', 'unknown'],
  ]) assert.equal(releaseCut(release, filename, title), cut)
})
