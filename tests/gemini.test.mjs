import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { after, before, test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer, preview } from 'vite'
import { geminiSubtitles, maxParallel } from '../server/gemini.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = await mkdtemp(join(tmpdir(), 'even-film-'))
const localFetch = globalThis.fetch
const key = 'fixture-gemini-key'
const env = { GEMINI_API_KEY: key, GEMINI_MODEL: '', ANTHROPIC_API_KEY: 'fixture-former-provider',
  VITE_LLM_API_KEY: 'fixture-legacy', VITE_TARGET_LANGUAGE: 'Chinese (Simplified)', EVEN_SUBTITLE_CACHE_DIR: join(temp, 'tracks') }
const old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
const requests = []
let vite, service, url, respond
let active = 0, mostActive = 0

function track(title, n = 3) {
  return { title, cues: Array.from({ length: n }, (_, i) => ({ start: i * 1700, end: i * 1700 + 1450, text: 'Sample subtitle ' + (i + 1) })) }
}
function post(body, origin = url) {
  return localFetch(origin, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}
function reply({ rows }, outputs = rows.map(([id]) => ({ id, text: '字幕' + id })), finishReason = 'STOP') {
  return Response.json({ candidates: [{ finishReason, content: { role: 'model', parts: [{ text: JSON.stringify({ translations: outputs }) }] } }],
    usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 20 } })
}
async function provider(upstream, opts) {
  assert.equal(String(upstream), 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent')
  const body = JSON.parse(opts.body)
  const payload = JSON.parse(body.contents[0].parts[0].text)
  const call = { body, rows: payload.rows, payload, headers: new Headers(opts.headers), signal: opts.signal }
  requests.push(call)
  mostActive = Math.max(mostActive, ++active)
  try { return await respond(call) } finally { active-- }
}
async function dev() {
  const instance = await createServer({ root, cacheDir: join(temp, 'vite'), logLevel: 'silent', server: { host: '127.0.0.1', port: 0, watch: null, hmr: false } })
  await instance.listen()
  return instance
}
function route(instance) { return 'http://127.0.0.1:' + instance.httpServer.address().port + '/api/translate-track' }

before(async () => {
  Object.assign(process.env, env)
  globalThis.fetch = provider
  // The same handler as the dev and Beta services, with short waits before a retry.
  const handler = geminiSubtitles({ apiKey: key, fetchUpstream: provider, cacheDir: env.EVEN_SUBTITLE_CACHE_DIR, retryMs: 1, maxRetryMs: 40 })
  service = createHttpServer((req, res) => handler(req, res, () => { res.statusCode = 404; res.end() })).listen(0, '127.0.0.1')
  await once(service, 'listening')
  url = 'http://127.0.0.1:' + service.address().port + '/api/translate-track'
  vite = await dev()
})
after(async () => {
  globalThis.fetch = localFetch
  for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  await vite?.close()
  service?.closeAllConnections()
  await new Promise(r => service.close(r))
  await rm(temp, { recursive: true, force: true })
})

test('Gemini receives one fixed model and structured cue IDs; reordered replies preserve timing', async () => {
  respond = call => reply(call, call.rows.toReversed().map(([id]) => ({ id, text: '译文' + id })))
  const response = await post({ ...track('Complete film'), model: 'ignored', max_tokens: 999999, tools: ['ignored'] }, route(vite))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { translations: ['译文1', '译文2', '译文3'] })
  const { body, headers, rows } = requests.at(-1)
  assert.equal(headers.get('x-goog-api-key'), key)
  assert.doesNotMatch(JSON.stringify(Array.from(headers)), /fixture-former-provider|fixture-legacy/)
  assert.equal(body.tools, undefined); assert.ok(body.generationConfig.maxOutputTokens <= 65536)
  assert.match(body.systemInstruction.parts[0].text, /Chinese \(Simplified\)/)
  assert.equal(body.generationConfig.responseMimeType, 'application/json')
  assert.equal(body.generationConfig.responseJsonSchema.properties.translations.type, 'array')
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'MINIMAL')
  assert.ok(body.safetySettings.length && body.safetySettings.every(s => s.threshold === 'OFF'))
  assert.deepEqual(rows, [[1, 'Sample subtitle 1'], [2, 'Sample subtitle 2'], [3, 'Sample subtitle 3']])
})
test('no raw speech or incomplete timing is accepted and the former line endpoint is absent', async () => {
  const count = requests.length, origin = route(vite)
  assert.deepEqual(await (await localFetch(origin)).json(), { configured: true })
  for (const b of [null, { text: 'live microphone' }, { cues: [] }, { cues: [{ start: 50, end: 2, text: 'x' }] },
    { cues: [{ start: 1, end: 10, text: ' ' }] }, { cues: track('x').cues.toReversed() }]) assert.equal((await post(b, origin)).status, 400)
  assert.equal((await post({ text: 'Hello' }, origin.replace('-track', ''))).status, 404)
  assert.equal((await localFetch(origin, { method: 'POST', body: 'plain text' })).status, 415)
  assert.equal((await localFetch(origin, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' })).status, 400)
  assert.equal((await localFetch(origin, { method: 'DELETE' })).status, 405)
  assert.equal((await post({ cues: ['x'.repeat(4 * 1024 * 1024)] }, origin)).status, 413)
  assert.equal(requests.length, count)
})
test('a feature-length SRT is translated in short sections, eight at a time, in order and with context', async () => {
  const count = requests.length
  mostActive = 0
  // Later sections answer first, so the order must come from the file.
  respond = async call => { await new Promise(r => setTimeout(r, 120 - call.rows[0][0] / 20)); return reply(call) }
  const res = await post(track('Long feature', 1618))
  assert.equal(res.status, 200)
  assert.deepEqual((await res.json()).translations, Array.from({ length: 1618 }, (_, i) => '字幕' + (i + 1)))
  const calls = requests.slice(count).sort((a, b) => a.rows[0][0] - b.rows[0][0])
  assert.equal(calls.length, 17); assert.equal(mostActive, maxParallel)
  assert.deepEqual(calls.flatMap(c => c.rows.map(([id]) => id)), Array.from({ length: 1618 }, (_, i) => i + 1))
  for (const [i, { payload, rows }] of calls.entries()) {
    assert.ok(rows.length >= 95 && rows.length <= 96)
    assert.equal(payload.preceding_context.length, i ? 12 : 0)
    assert.equal(payload.following_context.length, i < calls.length - 1 ? 4 : 0)
  }
})
test('the number of sections follows the file, and no more than eight run at once', async () => {
  for (const [n, sections, parallel] of [[1, 1, 1], [100, 1, 1], [101, 2, 2], [800, 8, 8], [3200, 32, 8]]) {
    const count = requests.length
    mostActive = 0
    respond = async call => { await new Promise(r => setTimeout(r, 5)); return reply(call) }
    const { translations } = await (await post(track('Length ' + n, n))).json()
    assert.equal(translations.length, n); assert.equal(translations.at(-1), '字幕' + n)
    assert.equal(requests.length - count, sections); assert.ok(mostActive <= parallel)
    assert.ok(requests.slice(count).every(c => c.rows.length <= 100))
  }
})
test('concurrent requests share one translation, persisted results survive a preview restart', async t => {
  const count = requests.length
  respond = async call => { await new Promise(r => setTimeout(r, 50)); return reply(call) }
  const file = track('Concurrent film')
  const [one, two] = await Promise.all([post(file, route(vite)), post(file, route(vite))])
  assert.deepEqual(await one.json(), await two.json())
  await writeFile(join(temp, 'index.html'), '<title>Preview</title>')
  const instance = await preview({ root, logLevel: 'silent', build: { outDir: temp }, preview: { host: '127.0.0.1', port: 0 } })
  t.after(() => new Promise(r => instance.httpServer.close(r)))
  assert.equal((await post(file, route(instance))).status, 200)
  assert.equal(requests.length, count + 1)
})
for (const status of [400, 401, 402, 403, 404]) {
  test('Gemini HTTP ' + status + ' is not repeated and leaves the file retryable without caching a partial result', async () => {
    const file = track('Error ' + status), count = requests.length
    respond = () => Response.json({ error: { code: status, message: 'private details' } }, { status })
    const failure = await post(file); assert.equal(failure.status, status)
    assert.deepEqual(await failure.json(), { error: 'gemini_request_failed' })
    assert.equal(requests.length, count + 1)
    respond = call => reply(call); assert.equal((await post(file)).status, 200)
    assert.equal(requests.length, count + 2)
  })
}
for (const status of [429, 500, 502, 503, 504]) {
  test('Gemini HTTP ' + status + ' is repeated a few times before the file fails', async () => {
    let count = requests.length
    respond = () => Response.json({ error: { code: status, message: 'private details' } }, { status })
    const file = track('Busy ' + status)
    const failure = await post(file); assert.equal(failure.status, status)
    assert.deepEqual(await failure.json(), { error: 'gemini_request_failed' })
    assert.equal(requests.length, count + 4)
    count = requests.length
    respond = call => requests.length < count + 3 ? Response.json({}, { status }) : reply(call)
    assert.equal((await post(file)).status, 200)
    assert.equal(requests.length, count + 3)
  })
}
test('a rate-limit reply sets the wait, and a wait that is too long fails at once', async () => {
  const limited = retryDelay => Response.json({ error: { code: 429, details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }] } }, { status: 429 })
  let count = requests.length
  const started = performance.now()
  respond = call => requests.length === count + 1 ? limited('0.03s') : reply(call)
  assert.equal((await post(track('Short wait'))).status, 200)
  assert.ok(performance.now() - started >= 28); assert.equal(requests.length, count + 2)
  count = requests.length
  respond = () => limited('3600s')
  assert.equal((await post(track('Long wait'))).status, 429)
  assert.equal(requests.length, count + 1)
})
test('one failed section stops the others and nothing partial is cached', async () => {
  const file = track('Section failure', 800)
  let stopped = 0
  respond = call => {
    if (call.rows[0][0] === 1) return Response.json({}, { status: 403 })
    return new Promise((resolve, reject) => call.signal.addEventListener('abort', () => { stopped++; reject(call.signal.reason) }, { once: true }))
  }
  assert.equal((await post(file)).status, 403)
  assert.equal(stopped, 7)
  const count = requests.length
  respond = call => reply(call)
  assert.equal((await (await post(file)).json()).translations.length, 800)
  assert.equal(requests.length, count + 8)
})
test('a missing, repeated or empty cue never produces a partial translated file', async () => {
  for (const [i, output] of [[0, []], [1, [{ id: 1, text: '甲' }, { id: 1, text: '乙' }]], [2, [{ id: 1, text: '' }, { id: 2, text: '乙' }]]]) {
    const count = requests.length
    respond = call => reply(call, output)
    assert.equal((await post(track('Invalid ' + i, 2))).status, 502)
    assert.equal(requests.length, count + 2)
  }
  // One bad reply is repaired by asking again.
  const count = requests.length
  respond = call => requests.length === count + 1 ? reply(call, []) : reply(call)
  assert.equal((await post(track('Repaired', 2))).status, 200)
})
test('truncated output is rebuilt in order; network failure leaves no cached result', async () => {
  const count = requests.length
  respond = call => call.rows.length > 8 ? reply(call, [], 'MAX_TOKENS') : reply(call)
  assert.deepEqual((await (await post(track('Truncation', 16))).json()).translations, Array.from({ length: 16 }, (_, i) => '字幕' + (i + 1)))
  assert.equal(requests.length, count + 3)
  respond = () => { throw new TypeError('connection lost') }
  const file = track('Network failure')
  const failure = await post(file)
  assert.equal(failure.status, 502); assert.deepEqual(await failure.json(), { error: 'gemini_unavailable' })
  respond = call => reply(call); assert.equal((await post(file)).status, 200)
})
test('cues without a word are not sent and keep their place', async () => {
  const count = requests.length
  respond = call => reply(call)
  const file = track('Music', 4)
  file.cues[1].text = '[♪♪♪]'; file.cues[3].text = '...'
  assert.deepEqual(await (await post(file)).json(), { translations: ['字幕1', '[♪♪♪]', '字幕3', '...'] })
  assert.deepEqual(requests.at(-1).rows.map(([id]) => id), [1, 3])
  assert.equal(requests.length, count + 1)
})
test('a single refused line keeps its original text; a mostly refused film fails', async () => {
  for (const refuse of [
    call => reply(call, [], 'PROHIBITED_CONTENT'),
    () => Response.json({ promptFeedback: { blockReason: 'SAFETY' } }),
  ]) {
    respond = call => call.rows.some(([id]) => id === 5) ? refuse(call) : reply(call)
    const { translations } = await (await post(track('One refused line ' + refuse, 12))).json()
    assert.deepEqual(translations, Array.from({ length: 12 }, (_, i) => i === 4 ? 'Sample subtitle 5' : '字幕' + (i + 1)))
  }
  respond = call => reply(call, [], 'RECITATION')
  assert.equal((await post(track('Refused film', 12))).status, 502)
})
// Read a streamed reply line by line, as the phone does.
async function watch(body, signal) {
  const response = await localFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal })
  const reader = response.body.getReader(), decoder = new TextDecoder(), waiting = []
  let pending = ''
  async function line() {
    while (!waiting.length) {
      const { done, value } = await reader.read()
      if (done) return null
      pending += decoder.decode(value, { stream: true })
      const lines = pending.split('\n')
      pending = lines.pop()
      waiting.push(...lines.map(l => JSON.parse(l)))
    }
    return waiting.shift()
  }
  async function rest() {
    const lines = []
    for (let l; (l = await line());) lines.push(l)
    return lines
  }
  return { response, line, rest }
}
// Fill one array with every piece of a streamed reply.
function assemble(lines, texts = []) {
  for (const { first, texts: piece = [] } of lines) piece.forEach((text, n) => { texts[first + n] = text })
  return texts
}
// A provider whose replies the test lets through one at a time.
function gate() {
  const held = []
  respond = call => new Promise((resolve, reject) => {
    held.push(Object.assign(call, { release: word => resolve(reply(call, word && call.rows.map(([id]) => ({ id, text: word + id })))), fail: status => resolve(Response.json({}, { status })) }))
    call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true })
  })
  async function until(n) { while (held.length < n) await new Promise(r => setTimeout(r, 2)) }
  return { held, until }
}
const span = call => [call.rows[0][0] - 1, call.rows.at(-1)[0]]

test('a viewer gets the lines on screen first, then each piece as it is ready', async () => {
  const { held, until } = gate()
  const file = track('Streamed film', 800)
  const { response, line, rest } = await (async () => {
    const watching = watch({ ...file, at: 250 })
    await until(9)
    // One short urgent request for the scene, and the eight usual workers.
    assert.deepEqual(span(held[0]), [250, 270])
    assert.deepEqual(held.slice(1).map(span), [[270, 300], [300, 400], [400, 500], [500, 600], [600, 700], [700, 800], [0, 100], [100, 200]])
    held[0].release()
    return watching
  })()
  assert.equal(response.status, 200)
  assert.match(response.headers.get('content-type'), /^application\/x-ndjson/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const texts = Array.from({ length: 800 }, (_, i) => '字幕' + (i + 1))
  assert.deepEqual(await line(), { first: 250, texts: texts.slice(250, 270) })
  // The worker that becomes free takes the lines just before the scene.
  held[7].release()
  assert.deepEqual(await line(), { first: 0, texts: texts.slice(0, 100) })
  await until(10)
  assert.deepEqual(span(held[9]), [200, 250])
  for (const call of held) call.release()
  const lines = await rest()
  assert.deepEqual(lines.pop(), { done: true })
  assert.deepEqual(assemble([{ first: 250, texts: texts.slice(250, 270) }, { first: 0, texts: texts.slice(0, 100) }, ...lines]), texts)
  // The complete film is saved. A later viewer gets it in one piece.
  const count = requests.length
  const again = await watch({ ...file, at: 799 })
  assert.deepEqual(await again.rest(), [{ first: 0, texts }, { done: true }])
  assert.deepEqual(await (await post(file)).json(), { translations: texts })
  assert.equal(requests.length, count)
})
test('a jump moves the same translation to the new scene and keeps what is ready', async () => {
  const { held, until } = gate()
  const file = track('Jump film', 1600)
  const controller = new AbortController()
  const watching = watch({ ...file, at: 0 }, controller.signal)
  await until(9)
  assert.deepEqual(span(held[0]), [0, 20])
  held[0].release()
  const first = await watching
  assert.equal((await first.line()).texts.length, 20)
  controller.abort()
  // The phone asks again from the new position.
  const jumped = watch({ ...file, at: 1250 })
  await until(10)
  assert.deepEqual(span(held[9]), [1250, 1270])
  held[9].release()
  const second = await jumped
  // Lines that are ready are sent at once, and no line is asked for twice.
  assert.deepEqual([(await second.line()).first, (await second.line()).first], [0, 1250])
  held[1].release()
  await until(11)
  assert.deepEqual(span(held[10]), [1270, 1300])
  // Going back to a scene that is ready asks for nothing.
  const count = requests.length
  const back = await watch({ ...file, at: 0 })
  assert.equal((await back.line()).first, 0)
  assert.equal(requests.length, count)
  respond = call => reply(call)
  for (const call of held) call.release()
  const texts = Array.from({ length: 1600 }, (_, i) => '字幕' + (i + 1))
  const lines = await back.rest()
  assert.deepEqual(lines.at(-1), { done: true })
  assert.equal((await second.rest()).filter(l => l.done).length, 1)
  assert.deepEqual(await (await post(file)).json(), { translations: texts })
  const asked = requests.filter(c => c.payload.title === 'Jump film').flatMap(c => c.rows.map(([id]) => id))
  assert.equal(asked.length, new Set(asked).size)
})
test('a jump into a section that is still being translated asks for the scene at once; the first answer stays', async () => {
  const { held, until } = gate()
  const file = track('Overlap film', 100)
  const watching = watch({ ...file, at: 0 })
  await until(2)
  assert.deepEqual(held.map(span), [[0, 20], [20, 100]])
  held[0].release()
  const first = await watching
  await first.line()
  const second = watch({ ...file, at: 60 })
  await until(3)
  assert.deepEqual(span(held[2]), [60, 80])
  held[2].release()
  assert.deepEqual((await first.line()).first, 60)
  // The same scene is not asked for a third time.
  const third = await watch({ ...file, at: 60 })
  await third.line()
  assert.equal(held.length, 3)
  held[1].release('别的说法')
  const lines = await first.rest()
  assert.equal(lines[0].first, 20)
  assert.deepEqual(lines[0].texts, Array.from({ length: 80 }, (_, i) => (i >= 40 && i < 60 ? '字幕' : '别的说法') + (21 + i)))
  assert.deepEqual(lines.at(-1), { done: true })
  await (await second).rest(); await third.rest()
})
test('a failure keeps the pieces that were sent, saves no partial film, and a new try asks only for the rest', async () => {
  const { held, until } = gate()
  const file = track('Stopped film', 800)
  const watching = watch({ ...file, at: 0 })
  await until(9)
  held[0].release(); held[2].release()
  const first = await watching
  assert.equal((await first.line()).first, 0)
  assert.equal((await first.line()).first, 100)
  held[1].fail(403)
  assert.deepEqual(await first.rest(), [{ error: 'gemini_request_failed' }])
  const count = requests.length
  respond = call => reply(call)
  const again = await watch({ ...file, at: 0 })
  const lines = await again.rest()
  assert.deepEqual(lines.at(-1), { done: true })
  assert.deepEqual(assemble(lines), Array.from({ length: 800 }, (_, i) => '字幕' + (i + 1)))
  const asked = requests.slice(count).flatMap(c => c.rows.map(([id]) => id)).sort((a, b) => a - b)
  assert.deepEqual(asked, Array.from({ length: 800 }, (_, i) => i + 1).filter(id => id > 20 && (id <= 100 || id > 200)))
})
test('a failure before the first piece keeps its HTTP status', async () => {
  respond = () => Response.json({}, { status: 403 })
  const failed = await post({ ...track('Early failure', 300), at: 40 })
  assert.equal(failed.status, 403)
  assert.deepEqual(await failed.json(), { error: 'gemini_request_failed' })
})
test('a viewer who leaves does not stop the translation; a released app joins the same one', async () => {
  const { held, until } = gate()
  const file = track('Left film', 100), controller = new AbortController()
  const watching = watch({ ...file, at: 0 }, controller.signal).catch(() => null)
  await until(2)
  controller.abort()
  await watching
  const count = requests.length
  const whole = post(file)
  await new Promise(r => setTimeout(r, 20))
  for (const call of held) call.release()
  assert.equal((await (await whole).json()).translations.length, 100)
  assert.equal(requests.length, count)
})
test('only a position inside the film is accepted', async () => {
  const count = requests.length
  for (const at of [-1, 3, 1.5, '0', null]) assert.equal((await post({ ...track('Position'), at })).status, 400)
  assert.equal(requests.length, count)
})
test('no more than eight films are translated at once', async () => {
  const { held, until } = gate()
  const films = Array.from({ length: 8 }, (_, i) => post(track('Busy service ' + i)))
  await until(8)
  const ninth = await post({ ...track('Busy service 9'), at: 0 })
  assert.equal(ninth.status, 429); assert.deepEqual(await ninth.json(), { error: 'server_busy' })
  for (const call of held) call.release()
  for (const film of films) assert.equal((await film).status, 200)
})
test('no Gemini key spends no credits even when former provider keys exist', async t => {
  process.env.GEMINI_API_KEY = ''
  let instance
  try { instance = await dev() } finally { process.env.GEMINI_API_KEY = key }
  t.after(() => instance.close())
  const count = requests.length
  assert.deepEqual(await (await localFetch(route(instance))).json(), { configured: false })
  assert.equal((await post(track('Missing key'), route(instance))).status, 503)
  assert.equal(requests.length, count)
})
