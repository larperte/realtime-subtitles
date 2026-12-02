import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer, preview } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = await mkdtemp(join(tmpdir(), 'even-film-'))
const localFetch = globalThis.fetch
const key = 'fixture-console-key'
const env = { ANTHROPIC_API_KEY: key, ANTHROPIC_MODEL: '', ANTHROPIC_WORKSPACE_ID: 'wrkspc_fixture',
  ANTHROPIC_BASE_URL: 'https://unused-gateway.invalid', ANTHROPIC_AUTH_TOKEN: 'fixture-gateway',
  VITE_LLM_API_KEY: 'fixture-legacy', VITE_TARGET_LANGUAGE: 'Chinese (Simplified)', EVEN_SUBTITLE_CACHE_DIR: join(temp, 'tracks') }
const old = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]))
const requests = []
let server, url, respond
function track(title, n = 3) {
  return { title, cues: Array.from({ length: n }, (_, i) => ({ start: i * 1700, end: i * 1700 + 1450, text: 'Sample subtitle ' + (i + 1) })) }
}
function post(body, origin = url) {
  return localFetch(origin, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}
function reply({ body, rows }, outputs = rows.map(([id]) => ({ id, text: '字幕' + id })), stop_reason = 'end_turn') {
  const text = JSON.stringify({ translations: outputs })
  const base = { id: 'msg_fixture', type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 20 } }
  if (!body.stream) return Response.json({ ...base, stop_reason, content: [{ type: 'text', text }] })
  const events = [
    { type: 'message_start', message: { ...base, stop_reason: null, content: [] } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason, stop_sequence: null }, usage: base.usage },
    { type: 'message_stop' },
  ]
  return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
}
async function dev() {
  const instance = await createServer({ root, cacheDir: join(temp, 'vite'), logLevel: 'silent', server: { host: '127.0.0.1', port: 0, watch: null, hmr: false } })
  await instance.listen()
  return instance
}
function route(instance) { return 'http://127.0.0.1:' + instance.httpServer.address().port + '/api/translate-track' }
before(async () => {
  Object.assign(process.env, env)
  globalThis.fetch = async (upstream, opts) => {
    assert.equal(String(upstream), 'https://api.anthropic.com/v1/messages')
    const body = JSON.parse(opts.body)
    const payload = JSON.parse(body.messages[0].content)
    const call = { body, rows: payload.rows, payload, headers: new Headers(opts.headers) }
    requests.push(call)
    return respond(call)
  }
  server = await dev(); url = route(server)
})
after(async () => {
  globalThis.fetch = localFetch
  for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  await server?.close(); await rm(temp, { recursive: true, force: true })
})

test('the official Console receives a full file, one fixed model and structured cue IDs; reordered replies preserve timing', async () => {
  respond = call => reply(call, call.rows.toReversed().map(([id]) => ({ id, text: '译文' + id })))
  const file = track('Complete film')
  const response = await post({ ...file, model: 'ignored', max_tokens: 999999, tools: ['ignored'] })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { translations: ['译文1', '译文2', '译文3'] })
  const { body, headers, rows } = requests.at(-1)
  assert.equal(body.model, 'claude-haiku-5-5'); assert.ok(body.max_tokens < 999999)
  assert.equal(body.tools, undefined); assert.match(body.system, /Chinese \(Simplified\)/)
  assert.equal(body.output_config.format.type, 'json_schema')
  assert.ok([headers.get('x-api-key'), headers.get('authorization')].includes(key) || headers.get('authorization') === 'Bearer ' + key)
  assert.equal(headers.get('anthropic-workspace-id'), 'wrkspc_fixture')
  assert.equal(headers.get('anthropic-version'), '2026-10-21')
  assert.ok(!JSON.stringify(Array.from(headers)).includes('fixture-gateway'))
  assert.deepEqual(rows, [[1, 'Sample subtitle 1'], [2, 'Sample subtitle 2'], [3, 'Sample subtitle 3']])
})
test('no raw speech or incomplete timing is accepted and the former line endpoint is absent', async () => {
  const count = requests.length
  assert.deepEqual(await (await localFetch(url)).json(), { configured: true })
  for (const b of [null, { text: 'live microphone' }, { cues: [] }, { cues: [{ start: 50, end: 2, text: 'x' }] },
    { cues: [{ start: 1, end: 10, text: ' ' }] }, { cues: track('x').cues.toReversed() }]) assert.equal((await post(b)).status, 400)
  assert.equal((await post({ text: 'Hello' }, url.replace('-track', ''))).status, 404)
  assert.equal((await localFetch(url, { method: 'POST', body: 'plain text' })).status, 415)
  assert.equal((await localFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' })).status, 400)
  assert.equal((await localFetch(url, { method: 'DELETE' })).status, 405)
  assert.equal((await post({ cues: ['x'.repeat(4 * 1024 * 1024)] })).status, 413)
  assert.equal(requests.length, count)
})
test('a feature-length SRT uses one streaming Claude request for 1,600 cues', async () => {
  const count = requests.length
  respond = call => reply(call)
  const res = await post(track('Long feature', 1600))
  const result = await res.json()
  assert.equal(res.status, 200); assert.equal(result.translations.length, 1600)
  assert.equal(result.translations.at(-1), '字幕1600'); assert.equal(requests.length, count + 1)
  assert.equal(requests.at(-1).body.stream, true)
})
test('an oversized feature splits at cue boundaries with context and returns one complete track', async () => {
  const count = requests.length
  respond = call => reply(call)
  const res = await post(track('Very long film', 3200))
  assert.equal((await res.json()).translations.length, 3200)
  const calls = requests.slice(count)
  assert.ok(calls.length > 1); assert.equal(calls.at(-1).rows.at(-1)[0], 3200)
  assert.ok(calls[0].payload.following_context.length > 0); assert.ok(calls[1].payload.preceding_context.length > 0)
})
test('concurrent requests share one translation, persisted results survive a preview restart', async t => {
  const count = requests.length
  respond = async call => { await new Promise(r => setTimeout(r, 50)); return reply(call) }
  const file = track('Concurrent film')
  const [one, two] = await Promise.all([post(file), post(file)])
  assert.deepEqual(await one.json(), await two.json())
  await writeFile(join(temp, 'index.html'), '<title>Preview</title>')
  const instance = await preview({ root, logLevel: 'silent', build: { outDir: temp }, preview: { host: '127.0.0.1', port: 0 } })
  t.after(() => new Promise(r => instance.httpServer.close(r)))
  assert.equal((await post(file, route(instance))).status, 200)
  assert.equal(requests.length, count + 1)
})
for (const status of [400, 401, 403, 408, 429, 500, 504, 529]) {
  test('Claude HTTP ' + status + ' leaves the full-file job retryable without caching a partial result', async () => {
    const file = track('Error ' + status); const count = requests.length
    respond = () => Response.json({ error: { type: 'api_error', message: 'private details' } }, { status })
    const failure = await post(file); assert.equal(failure.status, status)
    assert.deepEqual(await failure.json(), { error: 'claude_request_failed' })
    respond = call => reply(call); assert.equal((await post(file)).status, 200)
    assert.equal(requests.length, count + 2)
  })
}
test('a missing, repeated, empty or refused cue never produces a partial translated file', async () => {
  for (const [i, output] of [[0, []], [1, [{ id: 1, text: '甲' }, { id: 1, text: '乙' }]], [2, [{ id: 1, text: '' }, { id: 2, text: '乙' }]]]) {
    respond = call => reply(call, output)
    assert.equal((await post(track('Invalid ' + i, 2))).status, 502)
  }
  respond = call => reply(call, [], 'refusal')
  assert.equal((await post(track('Refusal'))).status, 502)
})
test('truncated output is rebuilt in order; network failure leaves no cached result', async () => {
  const count = requests.length
  respond = call => call.rows.length > 2 ? reply(call, [], 'max_tokens') : reply(call)
  assert.deepEqual(await (await post(track('Truncation', 4))).json(), { translations: ['字幕1','字幕2','字幕3','字幕4'] })
  assert.equal(requests.length, count + 3)
  respond = () => { throw new TypeError('connection lost') }
  const file = track('Network failure')
  assert.equal((await post(file)).status, 502)
  respond = call => reply(call); assert.equal((await post(file)).status, 200)
})
test('no Console key spends no credits even when a gateway and a legacy key exist', async t => {
  process.env.ANTHROPIC_API_KEY = ''
  let instance
  try { instance = await dev() } finally { process.env.ANTHROPIC_API_KEY = key }
  t.after(() => instance.close())
  const count = requests.length
  assert.deepEqual(await (await localFetch(route(instance))).json(), { configured: false })
  assert.equal((await post(track('Missing key'), route(instance))).status, 503)
  assert.equal(requests.length, count)
})
