// Upload the packed Beta to Even Hub, promote it, then check that the Beta
// channel serves the same bytes. Ask the user before running this.
//   npm run release:beta -- --message '<中文更新说明>'
//   npm run release:beta -- --dry-run --message '<中文更新说明>'   (prints the steps, runs nothing)
// Build first with `npm run pack:beta -- --service-url <url> --package-id <id>`.
// When the login has expired, run `npx evenhub login` in Terminal and let the user type.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
export const cliVersion = '0.2.0'
export const packageId = 'com.xensgames.realtimesubtitles'
export const serviceUrl = 'https://xensgames.com/evenapp-beta'
const cli = ['exec', '--yes', '--package=@evenrealities/evenhub-cli@' + cliVersion, '--', 'evenhub']

export function releaseSteps(version, message, downloadDir) {
  const file = 'releases/realtime-subtitles-' + version + '-beta.ehpk'
  return { file, steps: [
    [...cli, 'upload', file, '--package-id', packageId, '-m', message, '--json'],
    [...cli, 'promote', version, '--to', 'beta', '--package-id', packageId, '--json'],
    [...cli, 'ls', packageId, '--json'],
    [...cli, 'download', version, '-o', join(downloadDir, 'beta.ehpk'), '--package-id', packageId, '--json'],
  ] }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { message: { type: 'string', short: 'm' }, 'dry-run': { type: 'boolean' } } })
  if (!values.message) throw new Error('Provide --message with the Chinese release note.')
  const { version } = JSON.parse(await readFile(join(root, 'app.json'), 'utf8'))
  if (values['dry-run']) {
    const { file, steps } = releaseSteps(version, values.message, '<temp dir>')
    console.log('Dry run for Beta ' + version + '. Nothing is uploaded.')
    for (const args of steps) console.log('  npm ' + args.map(a => /[\s'"]/.test(a) ? JSON.stringify(a) : a).join(' '))
    console.log('  then compare the download with ' + file + ' byte for byte')
    if (!existsSync(join(root, file))) {
      console.error(file + ' is missing. Run `npm run pack:beta -- --service-url ' + serviceUrl + ' --package-id ' + packageId + '` first.')
      process.exitCode = 1
    }
  } else {
    const downloadDir = await mkdtemp(join(tmpdir(), 'evenhub-beta-'))
    const { file, steps } = releaseSteps(version, values.message, downloadDir)
    const local = await readFile(join(root, file))
    for (const args of steps) execFileSync('npm', args, { cwd: root, stdio: 'inherit' })
    if (!local.equals(await readFile(join(downloadDir, 'beta.ehpk')))) {
      throw new Error('The Beta channel does not serve the bytes of ' + file)
    }
    console.log('Beta ' + version + ' is live and matches ' + file + ' byte for byte.')
  }
}
