import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer as createSocket } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const temp = await mkdtemp(join(tmpdir(), 'even-silent-simulator-'))
const args = process.argv.slice(2)
const outputDir = args.find(arg => !arg.startsWith('--'))
const output = outputDir ? resolve(outputDir) : null
const require = createRequire(import.meta.url)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let server, child, timer, viewTimer
const viewCapture = new AbortController()
try {
  assert.equal(process.platform, 'darwin', 'This live check uses the macOS speech synthesizer')
  const binary = require.resolve('@evenrealities/sim-darwin-' + process.arch + '/bin/evenhub-simulator')
  if (output) await mkdir(output, { recursive: true })
  const speech = join(temp, 'dialogue')
  execFileSync('say', ['-v', 'Samantha', '-r', '155', '-o', speech + '.aiff', 'Why do you want to have a baby with me?'])
  // About -60 dBFS at the 95th percentile of 20 ms RMS levels for this voice.
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', speech + '.aiff', '-af', 'volume=0.004',
    '-ar', '16000', '-ac', '1', '-f', 's16le', speech + '.pcm'])
  const socket = createSocket()
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve))
  const automationPort = socket.address().port
  await new Promise(resolve => socket.close(resolve))

  async function screenshot(side, filename) {
    if (!output) return
    const response = await fetch('http://127.0.0.1:' + automationPort + '/api/screenshot/' + side, { signal: AbortSignal.timeout(12000) })
    assert.ok(response.ok)
    const png = Buffer.from(await response.arrayBuffer())
    assert.equal(png.toString('ascii', 1, 4), 'PNG')
    await writeFile(join(output, filename), png)
  }
  // WKWebView throttles timers in the unfocused test window. Observe it via
  // the isolated simulator's automation port without taking desktop focus.
  async function observeView() {
    try {
      const frame = await fetch('http://127.0.0.1:' + automationPort + '/api/screenshot/webview', { signal: viewCapture.signal })
      await frame.arrayBuffer()
    } catch { /* The simulator may still be starting or already closing. */ }
    if (!viewCapture.signal.aborted) viewTimer = setTimeout(observeView, 1250)
  }
  let complete, fail
  const finished = new Promise((resolve, reject) => { complete = resolve; fail = reject })
  server = await createServer({
    root, cacheDir: join(temp, 'vite'), logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
    plugins: [{
      name: 'simulator-audio-fixture',
      transformIndexHtml: { order: 'pre', handler: html => html.replace('src="/src/main.ts"', 'src="/tests/simulator-client.mjs"') },
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          try {
            if (req.url === '/__test/audio/dialogue') {
              res.end(await readFile(speech + '.pcm'))
              return
            }
            if (req.url !== '/__test/event' || req.method !== 'POST') return next()
            let body = ''
            for await (const chunk of req) body += chunk
            const { event, details } = JSON.parse(body)
            if (event === 'complete' && details.srt) {
              if (output) await writeFile(join(output, 'midnight-projection.zh.srt'), details.srt)
              delete details.srt
            }
            console.log(event, JSON.stringify(details))
            if (event === 'resume') {
              const response = await fetch('http://127.0.0.1:' + automationPort + '/api/input', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'click' }),
              })
              assert.ok(response.ok, 'The isolated simulator must accept the playback gesture')
            }
            if (event === 'glasses') {
              await sleep(100)
              await Promise.all([screenshot('glasses', 'truman-glasses.png'), screenshot('webview', 'truman-webview.png')])
            }
            if (event === 'alongside') {
              // The native renderer repaints after acknowledging a text container update.
              await sleep(300)
              await screenshot('glasses', details.stage === '采样中' ? 'sampling-with-subtitles.png' : 'corrected-with-subtitles.png')
            }
            if (event === 'search') await screenshot('webview', 'truman-search.png')
            res.end('ok')
            if (event === 'complete') complete()
            if (event === 'failed') fail(new Error(details.message))
          } catch (error) { res.statusCode = 500; res.end(); fail(error) }
        })
      },
    }],
  })
  await server.listen()
  const address = 'http://127.0.0.1:' + server.httpServer.address().port
  const html = await (await fetch(address)).text()
  assert.ok(html.includes('src="/tests/simulator-client.mjs"') && !html.includes('src="/src/main.ts"'))
  const startUrl = new URL(address)
  for (const flag of ['calibration-only', 'capture-fixture']) {
    if (args.includes('--' + flag)) startUrl.searchParams.set(flag, '')
  }
  child = spawn(binary, [startUrl.href, '--automation-port', String(automationPort)], { stdio: 'ignore' })
  void observeView()
  child.once('error', fail)
  child.once('exit', code => fail(new Error('Simulator exited with code ' + code)))
  timer = setTimeout(() => fail(new Error('Simulator test timed out')), 105000)
  await finished
} finally {
  viewCapture.abort()
  clearTimeout(viewTimer)
  clearTimeout(timer)
  child?.kill()
  await server?.close()
  await rm(temp, { recursive: true, force: true })
}
