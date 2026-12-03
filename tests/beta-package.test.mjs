import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { betaFiles, betaOptions } from '../scripts/pack-beta.mjs'

const run = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const script = join(root, 'scripts', 'pack-beta.mjs')
const service = 'https://subtitles-fixture.invalid'
const packageId = 'org.evenbetafixture.subtitles'
const args = ['--service-url', service + '/', '--package-id', packageId]

test('beta builds accept HTTPS origins and explicit deployment prefixes with a permanent package ID', () => {
  assert.deepEqual(betaOptions(args), { origin: service, serviceBase: service, packageId, output: undefined })
  for (const path of ['', '/', '/evenapp-beta/', '/services/v1.0']) {
    const options = betaOptions(['--service-url', service.toUpperCase() + ':443' + path, '--package-id', packageId])
    assert.equal(options.origin, service)
    assert.equal(options.serviceBase, service + path.replace(/\/$/, ''))
  }
  assert.throws(() => betaOptions([]), /--service-url/)
  assert.throws(() => betaOptions(['--service-url', service]), /--package-id/)
  const ambiguous = ['/./sub', '/sub/..', '/sub//other', '/sub/%2e%2e', '/sub%2Ftwo', '/sub\\other',
    '/sub?query', '/sub?', '/sub#section', '/sub#']
  for (const url of ['http://test.invalid', 'https://u:p@test.invalid/sub', 'https://@test.invalid', 'not-a-url',
    ...ambiguous.map(path => service + path)]) {
    assert.throws(() => betaOptions(['--service-url', url, '--package-id', packageId]), /--service-url/)
  }
  for (const id of ['com.example.realtimesubtitles', 'Nope', 'org.bad-id', 'org.1wrong']) {
    assert.throws(() => betaOptions(['--service-url', service, '--package-id', id]), /--package-id/)
  }
})

test('beta packaging cannot overwrite the simulator package or its dist files', async () => {
  for (const output of ['out.ehpk', 'dist/something.ehpk']) {
    await assert.rejects(run(process.execPath, [script, ...args, '--output', output], { cwd: root }), /simulator build/)
  }
})

async function checkBetaArchive(t, path) {
  const dir = await mkdtemp(join(tmpdir(), 'even-beta-package-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const output = join(dir, 'private-test.ehpk')
  const before = await readFile(join(root, 'app.json'), 'utf8')
  const env = { ...process.env }
  const keys = ['GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'DEEPGRAM_API_KEY', 'OPENSUBTITLES_API_KEY',
    'VITE_LLM_API_KEY', 'VITE_STT_API_KEY', 'VITE_SUB_API_KEY', 'EVEN_BETA_TOKEN']
  for (const key of keys) env[key] = 'private-beta-sentinel-' + key
  env.VITE_BETA_ACCESS = 'accidental-client-secret'
  await run(process.execPath, [script, '--service-url', service + path + '/', '--package-id', packageId,
    '--output', output], { cwd: root, env })
  const files = betaFiles(await readFile(output))
  const metadata = JSON.parse(files.get('app.json').toString())
  assert.equal(metadata.package_id, packageId)
  assert.equal(metadata.version, JSON.parse(before).version)
  assert.equal(metadata.min_sdk_version, '0.0.10')
  const publishedWhitelist = metadata.permissions.find(p => p.name === 'network').whitelist
  const baseWhitelist = JSON.parse(before).permissions.find(p => p.name === 'network').whitelist
  assert.deepEqual(new Set(publishedWhitelist), new Set([...baseWhitelist, service]))
  assert.match(files.get('dist/' + metadata.entrypoint).toString(), /src="\.\/assets\//)
  const contents = Buffer.concat([...files.values()]).toString('utf8')
  for (const flag of ['VITE_BETA_ACCESS', 'VITE_HAS_STT', 'VITE_HAS_SUB_REST']) {
    assert.ok(contents.includes(flag + ':"1"'))
  }
  assert.ok(contents.includes('VITE_SERVICE_BASE:"' + service + path + '"'))
  assert.doesNotMatch(contents, /private-beta-sentinel-|accidental-client-secret/)
  assert.equal(await readFile(join(root, 'app.json'), 'utf8'), before)
  assert.deepEqual(await readdir(dir), ['private-test.ehpk'])
}

for (const path of ['', '/evenapp-beta']) {
  test('Even Hub beta archive verifies its HTTPS base ' + (path || '/') + ' and origin whitelist', t => checkBetaArchive(t, path))
}
