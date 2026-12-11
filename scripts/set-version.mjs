// Set the app version in every place Even Hub and npm read it:
// app.json, package.json and the two top-level entries of package-lock.json.
//   node scripts/set-version.mjs 0.1.8
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
export const versionFiles = { 'app.json': 1, 'package.json': 1, 'package-lock.json': 2 }

/** Replace the first `count` "version" fields, keeping the file's own formatting. */
export function withVersion(text, version, count) {
  let left = count
  const next = text.replace(/("version":\s*")[^"]*(")/g, (match, open, close) => left-- > 0 ? open + version + close : match)
  if (left > 0) throw new Error('Expected ' + count + ' version fields')
  return next
}

export async function readVersions(dir = root) {
  const found = {}
  for (const [name, count] of Object.entries(versionFiles)) {
    found[name] = [...(await readFile(dir + name, 'utf8')).matchAll(/"version":\s*"([^"]*)"/g)].slice(0, count).map(m => m[1])
  }
  return found
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = process.argv[2]
  if (!/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error('Usage: node scripts/set-version.mjs <major.minor.patch>')
  for (const [name, count] of Object.entries(versionFiles)) {
    await writeFile(root + name, withVersion(await readFile(root + name, 'utf8'), version, count))
  }
  console.log('Version set to ' + version + ' in ' + Object.keys(versionFiles).join(', '))
}
