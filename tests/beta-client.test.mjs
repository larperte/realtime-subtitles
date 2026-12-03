import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { createServer as httpServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
let browser, service, temp, appOrigin, serviceOrigin
const first = 'test-only-first', replacement = 'test-only-replacement'
const requests = []
const files = {
  '/zh': '1\n00:00:00,000 --> 00:01:00,000\n中文字幕',
  '/en': '1\n00:00:00,000 --> 00:01:00,000\nAn English line',
}
before(async () => {
  service = httpServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    res.setHeader('Access-Control-Allow-Origin', appOrigin)
    res.setHeader('Access-Control-Allow-Headers', 'authorization,content-type,cache-control,pragma')
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
    const code = req.headers.authorization
    requests.push({ path, code, url: req.url, method: req.method })
    if (![first, replacement].some(value => code === 'Bearer ' + value) || req.url.includes('revoked')) {
      res.writeHead(401); res.end(JSON.stringify({ error: 'unauthorized' })); return
    }
    if (req.url.includes('provider-failure')) {
      res.writeHead(401); res.end(JSON.stringify({ error: 'provider_request_failed' })); return
    }
    if (req.url.includes('redirect')) {
      res.writeHead(307, { Location: '/untrusted-route' }); res.end(); return
    }
    const data = path.endsWith('/translate-track') ?
      (req.method === 'GET' ? { configured: false } : { translations: ['译文'] }) :
      path.endsWith('/api/speech') ? { results: { channels: [{ alternatives: [{ transcript: 'a line' }] }] } } :
      path.endsWith('/download') ? { link: 'https://subs5.strem.io/en' } :
      { data: [{ attributes: { language: 'en', feature_details: { imdb_id: 42, title: 'Beta Film', year: 2000 }, files: [{ file_id: 1 }] } }] }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data))
  })
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve))
  serviceOrigin = 'http://127.0.0.1:' + service.address().port
  temp = await mkdtemp(join(tmpdir(), 'even-beta-client-'))
  browser = await chromium.launch({ headless: true })
})
after(async () => {
  await browser?.close(); service?.closeAllConnections()
  if (service) await new Promise(resolve => service.close(resolve))
  if (temp) await rm(temp, { recursive: true, force: true })
})

async function checkPrivateBeta(t, prefix) {
  const serviceBase = serviceOrigin + prefix
  const dir = await mkdtemp(join(temp, 'app-'))
  await writeFile(join(dir, '.env'), 'VITE_BETA_ACCESS=1\nVITE_HAS_STT=1\nVITE_HAS_SUB_REST=1\nVITE_SERVICE_BASE=' + serviceBase)
  const app = await createServer({ root, configFile: false, envDir: dir, cacheDir: join(dir, 'cache'), logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    resolve: { alias: { '@evenrealities/even_hub_sdk': join(root, 'tests/bridge.mjs') } },
  })
  t.after(() => app.close())
  await app.listen()
  appOrigin = 'http://127.0.0.1:' + app.httpServer.address().port
  requests.length = 0
  const context = await browser.newContext()
  t.after(() => context.close())
  const page = await context.newPage()
  const siblingBase = prefix ? serviceOrigin : serviceOrigin + '/another-app'
  await page.addInitScript(base => localStorage.setItem('beta-access/' + base, 'other-service-code'), siblingBase)
  const publicRequests = []
  await page.route('https://**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    publicRequests.push({ origin: url.origin, code: req.headers().authorization })
    if (url.hostname === 'v3-cinemeta.strem.io') {
      return route.fulfill({ json: { metas: [{ id: 'tt0000042', name: 'Beta Film', releaseInfo: '2000' }] } })
    }
    if (url.hostname === 'opensubtitles-v3.strem.io') {
      return route.fulfill({ json: { subtitles: [{ lang: 'zhs', url: 'https://subs5.strem.io/zh' }] } })
    }
    return route.fulfill({ contentType: 'text/plain', body: files[url.pathname] || '' })
  })
  await page.goto(appOrigin)
  const widget = page.locator('.beta-access')
  const form = widget.locator('form')
  const input = widget.getByLabel('Beta 访问码')
  const submit = widget.locator('[type=submit]')
  const summary = widget.locator('summary')
  await form.waitFor()
  await input.fill('invalid'); await submit.click()
  await widget.getByText('访问码无效').waitFor()
  await input.fill(first); await submit.click()
  await widget.getByText('Beta 访问码已设置').waitFor()
  await page.waitForFunction(([base, code]) => localStorage.getItem('beta-access/' + base) === code, [serviceBase, first])
  assert.equal(await page.evaluate(base => localStorage.getItem('beta-access/' + base), siblingBase), 'other-service-code')
  assert.equal(await input.inputValue(), '')
  assert.ok(!await form.isVisible())

  await page.locator('#movieSearch').fill('Beta Film')
  await page.getByRole('button', { name: 'Beta Film (2000)' }).click()
  await page.getByText('影片字幕', { exact: true }).waitFor()
  assert.equal(await page.locator('#correct').isEnabled(), true)
  const calls = await page.evaluate(async () => {
    const { transcribePcm } = await import('/src/asr/stt.ts')
    const { translateTrack, translationConfigured } = await import('/src/translate/llm.ts')
    const transcript = await transcribePcm(new Uint8Array(32))
    const pieces = []
    const lines = await translateTrack('Beta Film', [{ start: 0, end: 1000, text: 'A line' }], 0,
      (first, texts) => pieces.push(first, ...texts), new AbortController().signal).done
    if (pieces.join() !== '0,译文') throw new Error('The whole-film reply of an older service was not shown')
    return { configured: await translationConfigured(), transcript: transcript.text, translation: lines[0].text }
  })
  assert.deepEqual(calls, { configured: false, transcript: 'a line', translation: '译文' })
  assert.deepEqual(new Set(requests.filter(req => req.code === 'Bearer ' + first).map(req => req.path)), new Set([
    '/api/speech', '/api/translate-track', '/opensubtitles/api/v1/subtitles', '/opensubtitles/api/v1/download',
  ].map(path => prefix + path)))
  assert.ok(publicRequests.length >= 4)
  assert.ok(publicRequests.every(req => req.code === undefined))

  await summary.click()
  await input.fill('bad-replacement'); await submit.click()
  await widget.getByText('访问码无效').waitFor()
  assert.equal(await page.locator('#correct').isEnabled(), true)
  await input.fill(replacement); await submit.click(); await page.waitForFunction(() => !document.querySelector('.beta-access').open)
  await page.reload(); await widget.getByText('Beta 访问码已设置').waitFor()
  const blocked = await page.evaluate(async ([base, sibling]) => {
    const { serviceFetch } = await import('/src/service.ts')
    const near = new URL(base)
    near.pathname = near.pathname.replace(/\/$/, '') + '-other/api/translate-track'
    const targets = [base + '/api/translate-track?redirect=1', base + '/untrusted-route',
      'https://subs5.strem.io/api/translate-track', sibling + '/api/translate-track', near.href]
    return Promise.all(targets.map(async url => {
      try { await serviceFetch(url); return false } catch { return true }
    }))
  }, [serviceBase, siblingBase])
  assert.deepEqual(blocked, [true, true, true, true, true])
  assert.equal(requests.at(-1).code, 'Bearer ' + replacement)
  assert.ok(requests.every(req => req.path.startsWith(prefix + '/api/') || req.path.startsWith(prefix + '/opensubtitles/api/')))
  assert.ok(publicRequests.every(req => req.code === undefined))
  await page.evaluate(async base => (await import('/src/service.ts')).serviceFetch(base + '/api/translate-track?provider-failure=1').then(r => r.status), serviceBase)
  assert.ok(!await form.isVisible())
  await page.evaluate(async base => (await import('/src/service.ts')).serviceFetch(base + '/api/translate-track?revoked=1').then(r => r.status), serviceBase)
  await widget.getByText('访问码已失效，请重新输入').waitFor()
  await input.fill(replacement); await submit.click(); await page.waitForFunction(() => !document.querySelector('.beta-access').open)
  await summary.click(); await widget.getByRole('button', { name: '清除访问码' }).click()
  const before = requests.length
  await page.reload(); await form.waitFor()
  const noCode = await page.evaluate(async base => {
    try { await (await import('/src/service.ts')).serviceFetch(base + '/api/translate-track'); return false } catch { return true }
  }, serviceBase)
  assert.ok(noCode)
  assert.equal(requests.length, before)
}

test('private beta pairs a device, confines credentials, and recovers after rotation or revocation', t => checkPrivateBeta(t, ''))
test('private beta under a shared host path isolates its stored code and its four authenticated routes', t => checkPrivateBeta(t, '/evenapp-beta'))
