// Deploy the Beta backend to the Bluehost VPS, or check it.
//   npm run backend:check            public probes, with the access code from this Mac
//   npm run backend:deploy           copy the build context, rebuild, then check (asks for the VPS password)
// Only the evenapp-beta container is touched; traefik, lamp and the other sites on the VPS are not.
// Keys live only in /opt/evenapp-beta/provider.env (root only). After editing only that file, run
// `docker compose up -d --force-recreate --wait` in /opt/evenapp-beta instead of a deploy.
// Rollback: /opt/evenapp-beta/backend.before-20261203-035739 and image tag before-20261203-035739.
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
export const host = 'root@50.6.251.130'
export const remoteDir = '/opt/evenapp-beta'
export const publicBase = 'https://xensgames.com/evenapp-beta'
/** The Docker build context. tests/repo-rules.test.mjs keeps it equal to .dockerignore. */
export const contextFiles = ['Dockerfile', '.dockerignore', 'package.json', 'package-lock.json', 'server/beta.mjs', 'server/gemini.mjs']
export const accessCodeFile = join(homedir(), 'Library/Application Support/Evenapp/RealtimeSubtitlesBeta/access-code.txt')

export async function check(base = publicBase, code) {
  code ??= (await readFile(accessCodeFile, 'utf8')).trim()
  const health = await fetch(base + '/healthz')
  if (health.status !== 200) throw new Error('/healthz returned ' + health.status)
  const anonymous = await fetch(base + '/api/translate-track')
  if (anonymous.status !== 401) throw new Error('anonymous /api/translate-track returned ' + anonymous.status)
  const authorized = await fetch(base + '/api/translate-track', { headers: { Authorization: 'Bearer ' + code } })
  const body = await authorized.json().catch(() => ({}))
  if (body.configured !== true) throw new Error('the access code on this Mac does not match EVEN_BETA_TOKEN on the VPS, or Gemini is unset')
  console.log('Backend healthy; the access code matches and translation is configured.')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === 'deploy') {
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
    const files = contextFiles.map(f => join(root, f))
    execFileSync('ssh', [host, `set -e; cd ${remoteDir}; cp -a backend backend.before-${stamp}; mkdir -p backend/server`], { stdio: 'inherit' })
    execFileSync('scp', [...files.filter(f => !f.includes('/server/')), host + ':' + remoteDir + '/backend/'], { stdio: 'inherit' })
    execFileSync('scp', [...files.filter(f => f.includes('/server/')), host + ':' + remoteDir + '/backend/server/'], { stdio: 'inherit' })
    execFileSync('ssh', [host, `cd ${remoteDir} && docker compose up -d --build --wait`], { stdio: 'inherit' })
  } else if (process.argv[2] !== 'check') throw new Error('Usage: node scripts/backend.mjs check|deploy')
  await check()
}
