import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as zlib from 'node:zlib'
import { parseArgs } from 'node:util'
import { loadEnv } from 'vite'

const root = fileURLToPath(new URL('../', import.meta.url))
const sdkVersion = '0.0.10'
const secretNames = [
  'EVEN_BETA_TOKEN', 'DEEPGRAM_API_KEY', 'OPENSUBTITLES_API_KEY', 'GEMINI_API_KEY', 'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN', 'VITE_STT_API_KEY', 'VITE_SUB_API_KEY', 'VITE_LLM_API_KEY',
]
const flags = { VITE_BETA_ACCESS: '1', VITE_HAS_STT: '1', VITE_HAS_SUB_REST: '1' }

export function betaOptions(args) {
  const { values } = parseArgs({ args, options: {
    'service-url': { type: 'string' }, 'package-id': { type: 'string' }, output: { type: 'string' },
  } })
  const raw = values['service-url']
  const url = raw && URL.canParse(raw) && new URL(raw)
  // Validate the literal prefix too: the URL parser silently removes dot segments.
  const address = /^https:\/\/[^/?#@%\\\s]+((?:\/[a-z0-9._~-]+)*\/?)$/i.exec(raw || '')
  if (!url || !address || (address[1] || '/') !== url.pathname) {
    throw new Error('Provide --service-url with a deployed HTTPS base URL and an unambiguous path.')
  }
  const packageId = values['package-id'] || ''
  if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(packageId) || /^com\.example(?:\.|$)/.test(packageId)) {
    throw new Error('Provide --package-id with the reverse-domain package ID for your Even Hub app.')
  }
  return { origin: url.origin, serviceBase: url.origin + url.pathname.replace(/\/$/, ''), packageId, output: values.output }
}

// EHPK v1 encodes each path and payload separately. Read the actual archive
// produced by the pinned CLI so the release checks also cover its packing step.
const mask = Buffer.from('EVEN REALITIES')
function decode(bytes) {
  const decoded = Buffer.from(bytes)
  for (let i = 0; i < decoded.length; i++) decoded[i] ^= mask[i % mask.length]
  return decoded
}

export function betaFiles(bytes) {
  if (bytes.toString('ascii', 0, 4) !== 'EHPK' || bytes.readUInt16LE(4) !== 1) {
    throw new Error('Unsupported Even Hub archive format.')
  }
  let cursor = bytes.readUInt32LE(8)
  const count = bytes.readUInt32LE(12)
  const files = new Map()
  for (let n = 0; n < count; n++) {
    const tag = bytes.readUInt32LE(cursor)
    if (tag === 0xbaa9bae5) {
      cursor += 8 + bytes.readUInt16LE(cursor + 6)
      continue
    }
    if (tag !== 0xbaa9bae4) throw new Error('Invalid Even Hub archive entry.')
    const storedLength = bytes.readUInt32LE(cursor + 4)
    const originalLength = bytes.readUInt32LE(cursor + 8)
    const compressed = bytes.readUInt8(cursor + 12)
    const pathLength = bytes.readUInt16LE(cursor + 14)
    cursor += 16
    const name = decode(bytes.subarray(cursor, cursor + pathLength)).toString('utf8')
    cursor += pathLength
    const payload = decode(bytes.subarray(cursor, cursor + storedLength))
    cursor += storedLength
    const data = compressed ? zlib.zstdDecompressSync(payload) : payload
    if (data.length !== originalLength || files.has(name)) throw new Error('Invalid Even Hub archive payload.')
    files.set(name, data)
  }
  if (bytes.readUInt32LE(cursor) !== 0xbaa9bae3) throw new Error('Incomplete Even Hub archive.')
  return files
}

function verifyRelease(files, expectedManifest, settings, secrets) {
  const manifest = JSON.parse(files.get('app.json'))
  if (manifest.package_id !== expectedManifest.package_id || manifest.version !== expectedManifest.version ||
      manifest.min_sdk_version !== sdkVersion || manifest.entrypoint !== expectedManifest.entrypoint ||
      !manifest.permissions.find(p => p.name === 'network')?.whitelist.includes(new URL(settings.VITE_SERVICE_BASE).origin) ||
      !files.has('dist/' + manifest.entrypoint)) throw new Error('Beta manifest or entry point verification failed.')

  const assets = []
  for (const [name, contents] of files) {
    if (secrets.some(secret => contents.includes(secret))) throw new Error('A private credential was found in the package.')
    if (name.endsWith('.js')) assets.push(contents.toString('utf8'))
  }
  const compiled = assets.join('\n')
  for (const [key, value] of Object.entries(settings)) {
    // Vite emits the public import.meta.env record as a JavaScript object.
    if (![key, JSON.stringify(key)].some(field => compiled.includes(field + ':' + JSON.stringify(value)))) {
      throw new Error('Missing beta build setting in the package: ' + key)
    }
  }
}

async function packBeta({ origin, serviceBase, packageId, output }) {
  if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('Beta archive verification requires Node.js 22.15 or later.')
  const manifest = JSON.parse(await readFile(join(root, 'app.json'), 'utf8'))
  if (manifest.min_sdk_version !== sdkVersion) throw new Error('Unexpected SDK version in app.json.')
  manifest.package_id = packageId
  const network = manifest.permissions.find(p => p.name === 'network')
  network.whitelist = [...new Set([...network.whitelist, origin])]

  const target = resolve(output ?? join(root, 'releases', 'realtime-subtitles-' + manifest.version + '-beta.ehpk'))
  if (!target.endsWith('.ehpk')) throw new Error('--output must end in .ehpk.')
  const projectDir = await realpath(root)
  // Resolve the nearest existing ancestor before creating staging directories.
  let ancestor = dirname(target)
  let absolute
  while (!absolute) {
    try { absolute = await realpath(ancestor) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      ancestor = dirname(ancestor)
    }
  }
  const canonical = resolve(absolute, relative(ancestor, target))
  const dist = join(projectDir, 'dist')
  if (canonical === join(projectDir, 'out.ehpk') || canonical.startsWith(dist + sep)) {
    throw new Error('Choose an output separate from the simulator build.')
  }
  const settings = { ...flags, VITE_SERVICE_BASE: serviceBase }
  const configured = loadEnv('production', root, secretNames)
  const secrets = secretNames.flatMap(key => [configured[key], process.env[key]])
    .map(value => value?.trim()).filter(value => value && value.length >= 8)
  const env = { ...process.env, ...settings }
  for (const key of secretNames) env[key] = ''
  const run = (script, args) => execFileSync(process.execPath, [join(root, 'node_modules', script), ...args], {
    cwd: root, env, stdio: 'inherit',
  })
  await mkdir(dirname(target), { recursive: true })
  const stage = await mkdtemp(join(dirname(target), '.even-beta-'))
  try {
    const manifestFile = join(stage, 'app.json')
    const buildDir = join(stage, 'dist')
    const archive = join(stage, 'beta.ehpk')
    await writeFile(manifestFile, JSON.stringify(manifest, null, 2))
    run('typescript/bin/tsc', ['--noEmit'])
    run('vite/bin/vite.js', ['build', '--outDir', buildDir])
    run('@evenrealities/evenhub-cli/main.js', ['pack', manifestFile, buildDir, '--sdk-ver', sdkVersion, '-o', archive])
    verifyRelease(betaFiles(await readFile(archive)), manifest, settings, secrets)
    await rename(archive, target)
    console.log('Verified beta package ' + target)
  } finally {
    await rm(stage, { force: true, recursive: true })
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { await packBeta(betaOptions(process.argv.slice(2))) } catch (error) {
    console.error(basename(process.argv[1]) + ': ' + error.message)
    process.exitCode = 1
  }
}
