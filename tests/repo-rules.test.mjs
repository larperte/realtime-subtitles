// Project rules that used to live as prose in CLAUDE.md.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { decide } from '../scripts/agent-guard.mjs'
import { accessCodeFile, contextFiles } from '../scripts/backend.mjs'
import { cliVersion, releaseSteps } from '../scripts/release-beta.mjs'
import { readVersions, withVersion } from '../scripts/set-version.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = name => readFile(root + name, 'utf8')
const tracked = () => execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean)

test('app.json, package.json and both package-lock.json entries carry one version', async () => {
  const versions = Object.values(await readVersions()).flat()
  assert.equal(versions.length, 4)
  assert.equal(new Set(versions).size, 1, 'Run `npm run version:set -- <version>`: ' + JSON.stringify(versions))
  assert.equal(withVersion('{"version": "1.0.0", "x": {"version": "2"}}', '1.0.1', 1), '{"version": "1.0.1", "x": {"version": "2"}}')
})

test('every environment variable the code reads is documented in .env.example', async () => {
  // Set by the build (flags), by the host (HOST, PORT, XDG_CACHE_HOME), or kept only so old keys never leak.
  const internal = new Set(['VITE_BETA_ACCESS', 'VITE_HAS_STT', 'VITE_HAS_SUB_REST', 'HOST', 'PORT', 'XDG_CACHE_HOME',
    'EVEN_BETA_LOCAL_ONLY', 'VITE_LLM_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])
  const example = await read('.env.example')
  const sources = tracked().filter(f => /^(src|server|scripts)\/.*\.(ts|mjs)$|^vite\.config\.ts$/.test(f))
  const used = new Set()
  for (const file of sources) {
    for (const m of (await read(file)).matchAll(/env(?:\.|\[')([A-Z][A-Z0-9_]{3,})|getViteEnv\('([A-Z0-9_]+)/g)) used.add(m[1] || m[2])
  }
  const missing = [...used].filter(key => !internal.has(key) && !new RegExp('^#?' + key + '=', 'm').test(example))
  assert.deepEqual(missing, [])
})

test('no tracked file contains a local provider key or the Beta access code', async () => {
  assert.ok(!tracked().some(f => /(^|\/)\.env(\.[^/]*)?\.local$|(^|\/)\.env$/.test(f)), 'a local env file is tracked')
  const secrets = []
  if (existsSync(root + '.env.local')) {
    for (const m of (await read('.env.local')).matchAll(/^\s*[A-Z0-9_]+\s*=\s*['"]?([^'"\s#]{12,})/gm)) secrets.push(m[1])
  }
  if (existsSync(accessCodeFile)) secrets.push((await readFile(accessCodeFile, 'utf8')).trim())
  for (const file of tracked()) {
    if (/\.(png|ehpk)$/.test(file)) continue
    const text = await read(file)
    for (const secret of secrets) assert.ok(!text.includes(secret), 'a secret value appears in ' + file)
  }
})

test('the backend deploy ships exactly the Docker build context', async () => {
  const allowed = (await read('.dockerignore')).split('\n').filter(l => l.startsWith('!')).map(l => l.slice(1))
  const matches = f => allowed.some(p => p === f || (p.endsWith('/*.mjs') && f.startsWith(p.slice(0, -5)) && f.endsWith('.mjs')))
  const shipped = tracked().filter(f => matches(f) && f !== 'server/')
  assert.deepEqual(contextFiles.filter(f => !['Dockerfile', '.dockerignore'].includes(f)).sort(), shipped.sort())
  for (const f of contextFiles) assert.ok(existsSync(root + f), f)
})

test('Beta releases use the pinned Even Hub CLI and upload the version in app.json', async () => {
  assert.equal(cliVersion, '0.2.0')
  const { version } = JSON.parse(await read('app.json'))
  const { file, steps } = releaseSteps(version, '说明', '/tmp/x')
  assert.equal(file, 'releases/realtime-subtitles-' + version + '-beta.ehpk')
  assert.deepEqual(steps.map(s => s[s.indexOf('evenhub') + 1]), ['upload', 'promote', 'ls', 'download'])
  assert.ok(steps.every(s => s.includes('--package=@evenrealities/evenhub-cli@0.2.0')))
})

test('a Beta dry run prints every release step and runs none of them', () => {
  const r = spawnSync(process.execPath, ['scripts/release-beta.mjs', '--dry-run', '-m', '测试'], { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: '' } })
  for (const step of ['upload', 'promote', 'ls', 'download']) assert.match(r.stdout, new RegExp('evenhub ' + step + ' '), step)
  assert.match(r.stdout, /Nothing is uploaded/)
  // PATH is empty, so any attempt to run npm would have thrown; a missing package only fails the check.
  assert.equal(r.status, r.stderr.includes('is missing') ? 1 : 0, r.stderr)
})

test('the agent hook refuses DSH and asks before publishing or touching the VPS', () => {
  for (const c of ['dsh run', 'npx dsh', 'cd x && dsh', 'node .dsh/bin.js']) assert.equal(decide(c)?.decision, 'deny', c)
  for (const c of ['npm run release:beta -- -m x', 'npx evenhub upload a.ehpk', 'npm exec --yes --package=@evenrealities/evenhub-cli@0.2.0 -- evenhub promote 0.1.8 --to beta',
    'npm run release:beta -- --dry-run -m x && npm run release:beta -- -m x', 'node scripts/release-beta.mjs -m "$(echo --dry-run)"',
    'ssh root@50.6.251.130', 'scp a root@50.6.251.130:/opt', 'npm run backend:deploy']) assert.equal(decide(c)?.decision, 'ask', c)
  for (const c of ['npm test', 'npm run pack:beta -- --service-url https://x', 'npm run backend:check', 'git diff', 'npm run release:beta -- --dry-run -m 说明', 'evenhub ls --json', 'grep -r dshow src']) {
    assert.equal(decide(c), null, c)
  }
})
