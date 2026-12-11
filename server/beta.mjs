import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { geminiSubtitles } from './gemini.mjs'

const speechPath = '/api/speech'
const translatePath = '/api/translate-track'
const subtitlePath = '/opensubtitles/api/v1/subtitles'
const downloadPath = '/opensubtitles/api/v1/download'
const methods = new Map([
  ['/healthz', ['GET']], [speechPath, ['POST']], [translatePath, ['GET', 'POST']],
  [subtitlePath, ['GET']], [downloadPath, ['POST']],
])
const corsHeaders = ['authorization', 'content-type', 'cache-control', 'pragma']
const loopbacks = new Set(['127.0.0.1', '::1', '[::1]', 'localhost', '::ffff:127.0.0.1'])
const hash = value => createHash('sha256').update(value).digest()
const failure = (status, code) => Object.assign(new Error(code), { status, code })

function reply(res, status, value) {
  if (res.destroyed || res.headersSent) return
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

function localRequest(req) {
  if (!loopbacks.has(req.socket.remoteAddress)) return false
  if (req.headers['sec-fetch-site'] === 'cross-site' && !req.headers.origin) return false
  try {
    const host = new URL('http://' + req.headers.host)
    const origin = req.headers.origin && new URL(req.headers.origin)
    return loopbacks.has(host.hostname) && (!origin || loopbacks.has(origin.hostname))
  } catch {
    return false
  }
}

function validateQuery(query, allowed) {
  for (const [key, value] of query) {
    if (!Object.hasOwn(allowed, key) || !allowed[key](value) || query.getAll(key).length !== 1) {
      throw failure(400, 'invalid_query')
    }
  }
}

function subtitleSearch(query) {
  if (query.has('query')) {
    validateQuery(query, { query: s => s.trim().length >= 2 && s.length <= 240, type: s => s === 'movie' })
  } else {
    validateQuery(query, {
      imdb_id: s => /^[1-9]\d{0,11}$/.test(s),
      languages: s => s.length <= 80 && s.split(',').every(l => /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i.test(l)),
      // OpenSubtitles redirects page=1 to the address without it, and redirects are refused.
      page: s => /^(?:[2-9]|[1-9]\d{1,3})$/.test(s),
      order_by: s => s === 'download_count', order_direction: s => s === 'desc',
    })
    if (!query.has('imdb_id') || !query.has('languages')) throw failure(400, 'invalid_query')
  }
}

async function readBody(req, type, limit) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== type) {
    throw failure(415, 'unsupported_content_type')
  }
  if (Number(req.headers['content-length']) > limit) throw failure(413, 'body_too_large')
  let length = 0
  const parts = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length
    if (length > limit) throw failure(413, 'body_too_large')
    parts.push(chunk)
  }
  return Buffer.concat(parts, length)
}

function calibrationWav(bytes) {
  return bytes.length > 44 && (bytes.length - 44) % 2 === 0 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.readUInt32LE(4) === bytes.length - 8 &&
    bytes.toString('ascii', 8, 16) === 'WAVEfmt ' && bytes.readUInt32LE(16) === 16 &&
    bytes.readUInt16LE(20) === 1 && bytes.readUInt16LE(22) === 1 && bytes.readUInt32LE(24) === 16000 &&
    bytes.readUInt32LE(28) === 32000 && bytes.readUInt16LE(32) === 2 && bytes.readUInt16LE(34) === 16 &&
    bytes.toString('ascii', 36, 40) === 'data' && bytes.readUInt32LE(40) === bytes.length - 44
}

async function forward(fetchUpstream, res, url, init) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  res.once('close', cancel)
  const timeout = setTimeout(cancel, 30000)
  try {
    const response = await fetchUpstream(url, { ...init, redirect: 'error', signal: controller.signal })
    if (!response.ok) {
      await response.body?.cancel()
      return reply(res, response.status >= 400 && response.status <= 599 ? response.status : 502, { error: 'provider_request_failed' })
    }
    reply(res, 200, await response.json())
  } catch {
    reply(res, controller.signal.aborted ? 504 : 502, { error: 'provider_unavailable' })
  } finally {
    clearTimeout(timeout)
    res.off('close', cancel)
  }
}

export function createBetaServer(env = process.env, fetchUpstream = fetch) {
  const host = env.HOST || '127.0.0.1'
  const token = env.EVEN_BETA_TOKEN?.trim()
  if (!token && !(env.EVEN_BETA_LOCAL_ONLY === '1' && loopbacks.has(host))) {
    throw new Error('Set EVEN_BETA_TOKEN, or explicitly enable EVEN_BETA_LOCAL_ONLY=1 on a loopback host.')
  }
  const expectedAuth = token ? hash('Bearer ' + token) : null
  const speechKey = env.DEEPGRAM_API_KEY || env.VITE_STT_API_KEY
  const subtitleKey = env.OPENSUBTITLES_API_KEY || env.VITE_SUB_API_KEY
  const subtitleHeaders = { 'Api-Key': subtitleKey, 'User-Agent': 'RealtimeSubtitles v0.1' }
  const speechOptions = {
    model: env.VITE_STT_MODEL || 'nova-3', language: env.VITE_STT_LANGUAGE || 'en', encoding: 'linear16',
    sample_rate: '16000', channels: '1', smart_format: 'true', punctuate: 'true',
  }
  const speechRules = Object.fromEntries(Object.entries(speechOptions).map(([key, value]) => [key, s => s === value]))
  const speechLanguages = new Set(['en', 'ja', 'ko', speechOptions.language])
  speechRules.language = value => speechLanguages.has(value)
  const translate = geminiSubtitles({
    fetchUpstream,
    apiKey: env.GEMINI_API_KEY?.trim(), model: env.GEMINI_MODEL?.trim() || undefined,
    cacheDir: env.EVEN_SUBTITLE_CACHE_DIR || undefined,
    language: env.VITE_TARGET_LANGUAGE || undefined,
  })
  let active = 0
  return createServer({ requestTimeout: 30000, headersTimeout: 15000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    let providerSlot = false
    try {
      const url = new URL(req.url, 'http://localhost')
      if (!req.url.startsWith('/') || req.url.startsWith('//') || url.pathname !== req.url.split('?')[0]) {
        return reply(res, 404, { error: 'not_found' })
      }
      const allowed = methods.get(url.pathname)
      if (!allowed) return reply(res, 404, { error: 'not_found' })
      if (!expectedAuth && !localRequest(req)) return reply(res, 403, { error: 'local_only' })
      res.setHeader('Access-Control-Allow-Origin', expectedAuth ? '*' : (req.headers.origin || 'http://localhost'))
      if (!expectedAuth) res.setHeader('Vary', 'Origin')
      if (req.method === 'OPTIONS') {
        const requestedHeaders = String(req.headers['access-control-request-headers'] || '').toLowerCase().split(',').map(h => h.trim()).filter(Boolean)
        if (!allowed.includes(req.headers['access-control-request-method']) || requestedHeaders.some(h => !corsHeaders.includes(h))) {
          return reply(res, 403, { error: 'preflight_denied' })
        }
        res.writeHead(204, {
          'Access-Control-Allow-Methods': allowed.join(', '),
          'Access-Control-Allow-Headers': corsHeaders.join(', '), 'Access-Control-Max-Age': '600',
        })
        return res.end()
      }
      if (url.pathname !== '/healthz' && expectedAuth && !timingSafeEqual(expectedAuth, hash(req.headers.authorization || ''))) {
        res.setHeader('WWW-Authenticate', 'Bearer')
        return reply(res, 401, { error: 'unauthorized' })
      }
      if (!allowed.includes(req.method)) {
        res.setHeader('Allow', [...allowed, 'OPTIONS'].join(', '))
        return reply(res, 405, { error: 'method_not_allowed' })
      }
      if (![speechPath, subtitlePath].includes(url.pathname)) validateQuery(url.searchParams, {})
      if (url.pathname === '/healthz') return reply(res, 200, { ok: true })
      if (url.pathname === translatePath && req.method === 'GET') return await translate(req, res)
      if (active >= 8) return reply(res, 429, { error: 'server_busy' })
      active++
      providerSlot = true

      if (url.pathname === translatePath) return await translate(req, res)
      if (url.pathname === speechPath) {
        validateQuery(url.searchParams, speechRules)
        if (!speechKey) throw failure(503, 'speech_not_configured')
        // A full calibration contains at most 8 seconds plus a short pre-roll.
        const body = await readBody(req, 'audio/wav', 10 * 32000 + 44)
        if (!calibrationWav(body)) throw failure(400, 'invalid_calibration_audio')
        const target = new URL('https://api.deepgram.com/v1/listen')
        const language = url.searchParams.get('language') ?? speechOptions.language
        target.search = new URLSearchParams({ ...speechOptions, language }).toString()
        return await forward(fetchUpstream, res, target, {
          method: 'POST', headers: { Authorization: 'Token ' + speechKey, 'Content-Type': 'audio/wav' }, body,
        })
      }
      if (!subtitleKey) throw failure(503, 'subtitles_not_configured')
      if (url.pathname === subtitlePath) {
        subtitleSearch(url.searchParams)
        const target = new URL('https://api.opensubtitles.com/api/v1/subtitles')
        target.search = url.searchParams.toString()
        return await forward(fetchUpstream, res, target, { headers: subtitleHeaders })
      }
      const bytes = await readBody(req, 'application/json', 1024)
      let data
      try { data = JSON.parse(bytes) } catch { throw failure(400, 'invalid_json') }
      if (!Number.isSafeInteger(data?.file_id) || data.file_id < 1 || Object.keys(data).length !== 1) {
        throw failure(400, 'invalid_file_id')
      }
      return await forward(fetchUpstream, res, 'https://api.opensubtitles.com/api/v1/download', {
        method: 'POST', headers: { ...subtitleHeaders, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      })
    } catch (error) {
      reply(res, error.status || 500, { error: error.status ? error.code : 'internal_error' })
    } finally {
      if (providerSlot) active--
      if (!req.complete && !req.destroyed) req.resume()
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const host = process.env.HOST || '127.0.0.1'
  const port = Number(process.env.PORT || 8787)
  const server = createBetaServer()
  server.listen(port, host, () => console.log('Beta service listening on %s port %d', host, server.address().port))
}
