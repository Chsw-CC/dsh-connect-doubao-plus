/**
 * Get past npm's one-time password prompt with a human in the loop.
 *
 * npm only offers WebAuthn security keys for 2FA -- there is no TOTP field to
 * fill in, so the OTP cannot be computed from a secret. The verification dialog
 * belongs to the operating system (Windows Hello / a physical key), which means
 * no amount of DOM clicking can satisfy it. This script therefore does the part
 * that CAN be automated and stops cleanly at the part that cannot.
 *
 * What it automates:
 *   - start `npm publish`, let it mint a web-auth URL
 *   - pull that URL out of the --json payload (npm masks it in the pretty
 *     output, but the JSON mode prints it verbatim)
 *   - open it in the browser and wait for the human to touch the key
 *   - re-run `npm publish` once the browser session produced a token
 *
 * What it cannot automate: the actual key touch. That is by design on npm's
 * side, and the reason docs/RELEASING.md sends unattended releases through
 * GitHub Actions + OIDC instead.
 *
 * Usage:
 *   node scripts/npm-2fa-publish.mjs            # publish the current version
 *   node scripts/npm-2fa-publish.mjs --dry-run  # only show the URL it would use
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const REGISTRY = 'https://registry.npmjs.org/'

/**
 * npm is a .cmd shim on Windows, which execFileSync cannot spawn directly
 * (ENOENT, not a permissions error). shell:true resolves it through cmd.exe.
 * The same trap exists in release-and-market.mjs; both must stay in step.
 */
const NEEDS_SHELL = process.platform === 'win32'
const AUTH_URL_RE = /https:\/\/www\.npmjs\.com\/auth\/cli\/[0-9a-f-]{36}/g

const argv = process.argv.slice(2)
const DRY = argv.includes('--dry-run')

function log(message) {
  console.log(message)
}

function fail(message) {
  console.error(`\n  error: ${message}\n`)
  process.exit(1)
}

function readVersion() {
  return JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
}

/** True when the registry already serves this version. */
function alreadyPublished(pkg, version) {
  try {
    execFileSync('npm', ['view', `${pkg}@${version}`, 'version', '--registry', REGISTRY], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: NEEDS_SHELL,
      timeout: 60_000,
    })
    return true
  } catch {
    return false
  }
}

/**
 * Run npm publish and return { code, authUrl }.
 *
 * --browser=false makes npm print the URL instead of trying to launch a browser
 * itself, and --json keeps the message unmasked. Both flags matter: the default
 * output renders the URL as https://www.npmjs.com/auth/cli/*** so it cannot be
 * scraped, which is the whole reason this script exists.
 */
function tryPublish(withOtp) {
  const args = ['publish', '--registry', REGISTRY, '--access', 'public', '--browser=false', '--json']
  if (withOtp) args.push(`--otp=${withOtp}`)
  try {
    const stdout = execFileSync('npm', args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: NEEDS_SHELL,
      timeout: 900_000,
      env: { ...process.env, NODE_OPTIONS: '--dns-result-order=ipv4first' },
    })
    return { code: 0, output: stdout, authUrl: null }
  } catch (error) {
    const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`
    const urls = output.match(AUTH_URL_RE) ?? []
    return { code: error.status ?? 1, output, authUrl: urls[0] ?? null }
  }
}

function openInBrowser(url) {
  // Windows first (this project is developed there), then macOS and Linux.
  const openers = [
    ['cmd', ['/c', 'start', '', url]],
    ['open', [url]],
    ['xdg-open', [url]],
  ]
  for (const [command, args] of openers) {
    try {
      const child = spawn(command, args, { detached: true, stdio: 'ignore' })
      child.unref()
      return true
    } catch {
      continue
    }
  }
  return false
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).name
const version = readVersion()

log(`\n${pkg}@${version}`)

if (alreadyPublished(pkg, version)) {
  log(`  ${version} is already on the registry -- nothing to publish`)
  log('  (bump the version first, or run scripts/release-and-market.mjs)')
  process.exit(0)
}

log('\n1. publish, expecting an OTP challenge')
const first = tryPublish(null)

if (first.code === 0) {
  log('  published without a challenge (token had bypass, or CI used OIDC)')
  process.exit(0)
}

if (!first.authUrl) {
  log('  publish failed and no web-auth URL came back:')
  log(first.output.split('\n').filter((l) => l.trim() !== '').slice(-8).map((l) => `    ${l}`).join('\n'))
  fail('cannot continue without an auth URL')
}

log(`  challenge: ${first.authUrl}`)

if (DRY) {
  log('\n--dry-run: stopping before opening the browser')
  process.exit(0)
}

log('\n2. open the auth page')
if (openInBrowser(first.authUrl)) {
  log('  browser launched')
} else {
  log('  could not launch a browser -- open this URL by hand:')
}
log(`\n    ${first.authUrl}\n`)
log('  npm will ask for a WebAuthn security key: touch it or use Windows Hello.')
log('  That step is intentionally not automatable; the verification dialog is')
log('  owned by the OS, not the page.')

// The web-auth session is polled by npm itself, which has already exited. The
// URL stores its approval server-side, so a later publish with the same token
// picks the session up -- which is why this waits for a keypress rather than
// trying to poll anything itself.
log('\n  press ENTER once the browser says the authentication succeeded...')
await new Promise((resolve) => {
  process.stdin.resume()
  process.stdin.once('data', () => resolve())
  process.stdin.once('end', () => resolve())
})

log('\n3. publish again')
const second = tryPublish(null)
if (second.code === 0) {
  log(`  published ${pkg}@${version}`)
  process.exit(0)
}

if (second.authUrl) {
  log(`  still challenged; approve this one and re-run:\n    ${second.authUrl}`)
  process.exit(1)
}

log(second.output.split('\n').filter((l) => l.trim() !== '').slice(-10).map((l) => `    ${l}`).join('\n'))
fail('publish failed after authentication')
