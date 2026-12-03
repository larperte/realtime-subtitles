import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

test('production assets resolve beside the entry point and exclude provider credentials', async t => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const dist = await mkdtemp(join(tmpdir(), 'even-build-'))
  t.after(() => rm(dist, { recursive: true, force: true }))
  const keys = ['VITE_STT_API_KEY', 'VITE_LLM_API_KEY', 'VITE_SUB_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']
  for (const key of keys) {
    const original = process.env[key]
    process.env[key] = 'private-build-sentinel-' + key
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original })
  }
  await build({ root, logLevel: 'silent', build: { outDir: dist } })
  const html = await readFile(join(dist, 'index.html'), 'utf8')
  assert.match(html, /src="\.\/assets\//)
  for (const name of await readdir(join(dist, 'assets'))) {
    const asset = await readFile(join(dist, 'assets', name), 'utf8')
    assert.ok(!asset.includes('private-build-sentinel-'))
  }
})
