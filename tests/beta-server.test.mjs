import assert from 'node:assert/strict'
import { once } from 'node:events'
import { get } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBetaServer } from '../server/beta.mjs'

const token = 'test-private-beta-code'
const headers = { Authorization: 'Bearer ' + token, Origin: 'https://installed-app.invalid' }
async function launch(t, env = {}, fetchUpstream = () => assert.fail('Unexpected provider request')) {
  const cache = await mkdtemp(join(tmpdir(), 'even-beta-service-'))
  const server = createBetaServer({ EVEN_BETA_TOKEN: token, EVEN_SUBTITLE_CACHE_DIR: cache, ...env }, fetchUpstream)
  t.after(async () => {
    await new Promise(resolve => { server.close(resolve); server.closeAllConnections() })
    await rm(cache, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return 'http://127.0.0.1:' + server.address().port
}
function wav() {
  const data = Buffer.alloc(44 + 3200)
  data.write('RIFF')
  data.writeUInt32LE(data.length - 8, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(16000, 24)
  data.writeUInt32LE(32000, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(data.length - 44, 40)
  return data
}
const postJson = body => ({
  method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
})
const postAudio = body => ({ method: 'POST', headers: { ...headers, 'Content-Type': 'audio/wav' }, body })
const routes = [
  ['/api/speech', 'POST'], ['/api/translate-track', 'GET'], ['/api/translate-track', 'POST'],
  ['/opensubtitles/api/v1/subtitles', 'GET'], ['/opensubtitles/api/v1/download', 'POST'],
]

test('private API requires a bearer even from an allowed WebView; health never returns configuration', async t => {
  const url = await launch(t)
  const health = await fetch(url + '/healthz')
  assert.deepEqual(await health.json(), { ok: true })
  for (const [path, method] of routes) {
    for (const auth of [{}, { Authorization: 'Bearer other-code' }]) {
      const response = await fetch(url + path, { method, headers: { Origin: 'null', ...auth } })
      assert.equal(response.status, 401)
      assert.deepEqual(await response.json(), { error: 'unauthorized' })
    }
  }
  const ready = await fetch(url + '/api/translate-track', { headers })
  assert.deepEqual(await ready.json(), { configured: false })
  assert.equal((await fetch(url + '/api/speech', postAudio(wav()))).status, 503)
  assert.equal((await fetch(url + '/api/translate-track', postJson({}))).status, 503)
  assert.equal((await fetch(url + '/opensubtitles/api/v1/subtitles?query=Truman', { headers })).status, 503)
})

test('private app preflight allows only supported methods and request headers', async t => {
  const url = await launch(t)
  const preflight = (method, fields) => fetch(url + '/api/speech', {
    method: 'OPTIONS', headers: {
      Origin: 'null', 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': fields,
    },
  })
  const ok = await preflight('POST', 'Authorization, Content-Type')
  assert.equal(ok.status, 204)
  assert.equal(ok.headers.get('Access-Control-Allow-Origin'), '*')
  assert.match(ok.headers.get('Access-Control-Allow-Headers'), /authorization/)
  assert.equal((await preflight('DELETE', 'content-type')).status, 403)
  assert.equal((await preflight('POST', 'x-arbitrary-header')).status, 403)
  assert.equal((await fetch(url + '/api/speech', { headers })).status, 405)
  assert.equal((await fetch(url + '/api/arbitrary', { headers })).status, 404)
})

test('token-free mode requires explicit opt-in, loopback binding and a local caller', async t => {
  assert.throws(() => createBetaServer({}), /EVEN_BETA_TOKEN/)
  assert.throws(() => createBetaServer({ EVEN_BETA_LOCAL_ONLY: '1', HOST: '0.0.0.0' }), /loopback/)
  const url = await launch(t, { EVEN_BETA_TOKEN: '', EVEN_BETA_LOCAL_ONLY: '1' })
  for (const origin of [undefined, url, 'http://localhost:8080']) {
    const init = origin ? { headers: { Origin: origin } } : {}
    assert.equal((await fetch(url + '/api/translate-track', init)).status, 200)
  }
  assert.equal((await fetch(url + '/api/translate-track', { headers: { Origin: 'https://public.invalid' } })).status, 403)
  const forged = await new Promise((resolve, reject) => {
    get(url + '/api/translate-track', { headers: { Host: 'public.invalid' } }, res => {
      res.resume()
      resolve(res.statusCode)
    }).on('error', reject)
  })
  assert.equal(forged, 403)
})

test('speech accepts only the fixed calibration format, upstream and credentials', async t => {
  const requests = []
  const url = await launch(t, { DEEPGRAM_API_KEY: 'fixture-stt-key', VITE_STT_ENDPOINT: 'https://wrong.invalid/' }, async (target, init) => {
    requests.push({ target: new URL(target), init })
    return Response.json({ results: { channels: [{ alternatives: [{ transcript: 'original dialogue' }] }] } })
  })
  const path = '/api/speech?model=nova-3&language=en&encoding=linear16&sample_rate=16000&channels=1&smart_format=true&punctuate=true'
  const audio = wav()
  const response = await fetch(url + path, postAudio(audio))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).results.channels[0].alternatives[0].transcript, 'original dialogue')
  assert.equal(requests[0].target.origin + requests[0].target.pathname, 'https://api.deepgram.com/v1/listen')
  assert.equal(requests[0].init.headers.Authorization, 'Token fixture-stt-key')
  assert.equal(requests[0].init.redirect, 'error')
  assert.deepEqual(requests[0].init.body, audio)
  for (const query of ['?model=anything', '?callback=https://wrong.invalid', '?language=en&language=en']) {
    assert.equal((await fetch(url + '/api/speech' + query, postAudio(audio))).status, 400)
  }
  assert.equal((await fetch(url + path, postJson({}))).status, 415)
  const stereo = wav()
  stereo.writeUInt16LE(2, 22)
  assert.equal((await fetch(url + path, postAudio(stereo))).status, 400)
  assert.equal((await fetch(url + path, postAudio(Buffer.alloc(450000)))).status, 413)
  assert.equal(requests.length, 1)
})

test('calibration language is chosen per request, preserves the configured default and rejects other options', async t => {
  let calls = 0
  const url = await launch(t, { DEEPGRAM_API_KEY: 'fixture-stt-key', VITE_STT_LANGUAGE: 'en-US' }, async target => {
    calls++
    const params = new URL(target).searchParams
    assert.equal(params.get('model'), 'nova-3')
    return Response.json({ language: params.get('language') })
  })
  const languages = ['ja', 'ko', null, 'en', 'ja', 'en-US']
  const responses = await Promise.all(languages.map(async language => {
    const query = language ? '?language=' + language : ''
    const response = await fetch(url + '/api/speech' + query, postAudio(wav()))
    assert.equal(response.status, 200)
    return (await response.json()).language
  }))
  assert.deepEqual(responses, ['ja', 'ko', 'en-US', 'en', 'ja', 'en-US'])
  for (const query of ['language=', 'language=fr', 'language=ja&language=ko', 'language=ko&model=nova-2']) {
    const response = await fetch(url + '/api/speech?' + query, postAudio(wav()))
    assert.equal(response.status, 400)
  }
  assert.equal(calls, languages.length)
})

test('subtitle requests limit the provider, title / release lookup and download payload', async t => {
  const requests = []
  const url = await launch(t, { OPENSUBTITLES_API_KEY: 'fixture-sub-key' }, async (target, init) => {
    requests.push({ target: new URL(target), init })
    if (init.method === 'POST') return Response.json({ link: 'https://download.invalid/test.srt' })
    return Response.json({ data: [] })
  })
  const root = url + '/opensubtitles/api/v1'
  for (const q of ['query=The+Truman+Show&type=movie', 'imdb_id=120382&languages=ze,zh-ca,zh-cn,zh-tw&order_by=download_count&order_direction=desc',
    'imdb_id=808151&languages=en&page=2']) {
    assert.equal((await fetch(root + '/subtitles?' + q, { headers })).status, 200)
  }
  const download = await fetch(root + '/download', postJson({ file_id: 10 }))
  assert.equal((await download.json()).link, 'https://download.invalid/test.srt')
  assert.deepEqual(requests.map(r => r.target.pathname), ['/api/v1/subtitles', '/api/v1/subtitles', '/api/v1/subtitles', '/api/v1/download'])
  assert.equal(requests[2].target.searchParams.get('page'), '2')
  for (const { target, init } of requests) {
    assert.equal(target.origin, 'https://api.opensubtitles.com')
    assert.equal(init.headers['Api-Key'], 'fixture-sub-key')
    assert.equal(init.headers.Authorization, undefined)
    assert.equal(init.redirect, 'error')
  }
  for (const q of ['', 'query=a', 'query=title&imdb_id=12', 'imdb_id=wrong&languages=en', 'imdb_id=1&languages=en&user_id=12',
    'query=Film&page=2', 'imdb_id=1&languages=en&page=0', 'imdb_id=1&languages=en&page=1', 'imdb_id=1&languages=en&page=2&page=3']) {
    assert.equal((await fetch(root + '/subtitles?' + q, { headers })).status, 400)
  }
  for (const body of [{ file_id: 0 }, { file_id: 10, format: 'unknown' }, null]) {
    assert.equal((await fetch(root + '/download', postJson(body))).status, 400)
  }
  assert.equal(requests.length, 4)
})

test('private translation delegates a timed track to Gemini and reuses its cache', async t => {
  let calls = 0
  const url = await launch(t, { GEMINI_API_KEY: 'fixture-gemini-key' }, async (target, init) => {
    calls++
    assert.equal(new URL(target).origin, 'https://generativelanguage.googleapis.com')
    assert.equal(new Headers(init.headers).get('x-goog-api-key'), 'fixture-gemini-key')
    return Response.json({ candidates: [{ finishReason: 'STOP',
      content: { role: 'model', parts: [{ text: JSON.stringify({ translations: [{ id: 1, text: '试映字幕' }] }) }] } }] })
  })
  assert.deepEqual(await (await fetch(url + '/api/translate-track', { headers })).json(), { configured: true })
  const body = { title: 'Preview', cues: [{ start: 50, end: 2000, text: 'Test preview.' }] }
  for (let i = 0; i < 2; i++) {
    const response = await fetch(url + '/api/translate-track', postJson(body))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { translations: ['试映字幕'] })
  }
  assert.equal((await fetch(url + '/api/translate-track', postJson({ transcript: 'word' }))).status, 400)
  assert.equal(calls, 1)
})

test('a private viewer receives each translated piece, and leaving frees the place for other requests', async t => {
  const held = []
  const url = await launch(t, { GEMINI_API_KEY: 'fixture-gemini-key' }, (target, init) => new Promise(resolve => {
    const { rows } = JSON.parse(JSON.parse(init.body).contents[0].parts[0].text)
    held.push(() => resolve(Response.json({ candidates: [{ finishReason: 'STOP', content: { role: 'model',
      parts: [{ text: JSON.stringify({ translations: rows.map(([id]) => ({ id, text: '字幕' + id })) }) }] } }] })))
  }))
  const cues = Array.from({ length: 60 }, (_, i) => ({ start: i * 2000, end: i * 2000 + 1500, text: 'Line ' + i }))
  const body = { title: 'Watched film', cues, at: 30 }
  const waiting = fetch(url + '/api/translate-track', postJson(body))
  while (held.length < 2) await new Promise(r => setTimeout(r, 2))
  held[0]()
  const response = await waiting
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  const reader = response.body.getReader()
  const piece = JSON.parse(new TextDecoder().decode((await reader.read()).value))
  assert.deepEqual(piece, { first: 30, texts: Array.from({ length: 20 }, (_, i) => '字幕' + (31 + i)) })
  await reader.cancel()
  // More viewers than places come and go while the film is being prepared.
  for (let i = 0; i < 12; i++) {
    const viewer = await fetch(url + '/api/translate-track', postJson({ ...body, at: 35 }))
    assert.equal(viewer.status, 200)
    await viewer.body.cancel()
    await new Promise(r => setTimeout(r, 5))
  }
  while (held.length < 2) await new Promise(r => setTimeout(r, 2))
  const last = await fetch(url + '/api/translate-track', postJson(body))
  for (const release of held) release()
  await new Promise(r => setTimeout(r, 20))
  for (const release of held) release()
  const lines = (await last.text()).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.at(-1), { done: true })
  assert.equal(lines.reduce((sum, line) => sum + (line.texts?.length ?? 0), 0), 60)
})

test('upstream failures cannot expose provider response bodies or credentials', async t => {
  const url = await launch(t, { VITE_SUB_API_KEY: 'fixture-secret' }, async () => new Response('private diagnostic fixture-secret', { status: 429 }))
  const response = await fetch(url + '/opensubtitles/api/v1/subtitles?query=Movie', { headers })
  assert.equal(response.status, 429)
  assert.deepEqual(await response.json(), { error: 'provider_request_failed' })
})

test('a burst of provider jobs is bounded and normal requests resume after capacity returns', async t => {
  const busy = Promise.withResolvers()
  const release = Promise.withResolvers()
  let calls = 0
  const url = await launch(t, { OPENSUBTITLES_API_KEY: 'fixture-sub-key' }, async () => {
    if (++calls === 8) busy.resolve()
    await release.promise
    return Response.json({ data: [] })
  })
  const lookup = () => fetch(url + '/opensubtitles/api/v1/subtitles?query=Preview', { headers })
  const pending = Array.from({ length: 8 }, lookup)
  try {
    await busy.promise
    assert.equal((await lookup()).status, 429)
    assert.equal((await fetch(url + '/healthz')).status, 200)
  } finally {
    release.resolve()
  }
  for (const result of await Promise.all(pending)) assert.equal(result.status, 200)
  assert.equal((await lookup()).status, 200)
})
