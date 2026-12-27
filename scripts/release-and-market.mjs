/**
 * One command: npm publish, GitHub Release, and the marketplace entry.
 *
 * These were three manual steps in a document, and they drifted exactly as you
 * would expect: the registry carried 0.21.2 while the marketplace entry still
 * pointed its `tarball` at a release two versions behind. A scheduled trigger is
 * only worth having if the three move together, so this script owns all of them.
 *
 * Order matters, and each step is a gate for the next:
 *   1. resolve the version    (explicit --version, else next patch after npm)
 *   2. local gate            typecheck, build, tests, locale, submission YAML
 *   3. bump + commit + tag   package.json and package-lock.json together
 *   4. push                  branch, then the tag
 *   5. npm publish           refuses a version that already exists
 *   6. GitHub Release        with the packed .tgz attached
 *   7. marketplace           rewrite `tarball`, push to the fork, open the PR
 *
 * It never forces, never deletes a tag, and never publishes a version that
 * differs from the one the tag points at.
 *
 * Usage:
 *   node scripts/release-and-market.mjs --dry-run
 *   node scripts/release-and-market.mjs
 *   node scripts/release-and-market.mjs --version 0.22.0
 *   node scripts/release-and-market.mjs --skip-market
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OWNER = 'Chsw-CC'
const REPO = 'dsh-connect-doubao-plus'
const PKG = 'dsh-connect-doubao-plus'
const MARKET_REPO = 'awesome-dsh-plugin'
const MARKET_UPSTREAM = 'awesome-dsh-plugin/awesome-dsh-plugin'
const ENTRY = `${OWNER}__${REPO}.yml`

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const argOf = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined
}

const DRY = flag('--dry-run')
const SKIP_MARKET = flag('--skip-market')
const SKIP_NPM = flag('--skip-npm')

function log(message) {
  console.log(message)
}
function fail(message) {
  console.error(`\n[FAIL] ${message}`)
  process.exit(1)
}

/**
 * npm/gh/node on Windows are `.cmd` shims, which `execFileSync` cannot spawn
 * directly (ENOENT, not a permissions error). `shell: true` resolves them through
 * cmd.exe. This is the difference between a scheduled release working and the
 * job failing every night on a command that works fine in a terminal.
 */
const NEEDS_SHELL = process.platform === 'win32'

/** Run a command; `mutating` is only about the dry-run guard. */
function run(command, args, options = {}) {
  if (DRY && options.mutating === true) {
    log(`  (dry) ${command} ${args.join(' ')}`)
    return ''
  }
  // cmd.exe does not preserve argv boundaries: an unquoted `-m chore(release): v1.19.0`
  // splits into three arguments and `v1.19.0` becomes a pathspec. Quote every
  // argument that cmd.exe would otherwise split.
  const shellArgs = NEEDS_SHELL
    ? args.map((a) => /[\s():"'&|^<>%]/.test(String(a)) ? `"${String(a).replace(/"/g, '\\"')}"` : String(a)).join(' ')
    : args.join(' ')
  log(`  $ ${command} ${shellArgs}`)
  try {
    return execFileSync(NEEDS_SHELL ? `${command} ${shellArgs}` : command, NEEDS_SHELL ? [] : args, {
      cwd: options.cwd ?? ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...(options.env ?? {}) },
      shell: NEEDS_SHELL,
      timeout: options.timeout ?? 900000,
    })
  } catch (error) {
    const detail = [error?.stdout, error?.stderr].filter(Boolean).join('\n').trim()
    fail(`${command} ${shellArgs} failed:\n${detail || error?.message}`)
  }
}

const tryRun = (command, args, options = {}) => {
  try {
    return execFileSync(command, args, {
      cwd: options.cwd ?? ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      shell: NEEDS_SHELL,
      timeout: options.timeout ?? 60000,
    }).trim()
  } catch {
    return null
  }
}

function parseSemver(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text ?? '').trim())
  return m ? m.slice(1).map(Number) : null
}

/** Compare two plain x.y.z strings; NaN-free, total. */
function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

function nextPatch(text) {
  const p = parseSemver(text)
  return p ? `${p[0]}.${p[1]}.${p[2] + 1}` : null
}
/* ---------------------------------------------------------------- *
 * 1. Which version is this release?
 * ---------------------------------------------------------------- */

/**
 * Decide the version to publish, and say why.
 *
 * The registry is the source of truth for 'what is already out there', not
 * package.json: the working tree can sit on an old branch (it did, at 0.16.0,
 * while npm already carried 0.21.2), and publishing a lower number silently
 * makes the marketplace hand out a package that is behind the registry.
 */
function resolveVersion() {
  const explicit = argOf('--version')
  const local = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
  const published = tryRun('npm', ['view', PKG, 'version']) ?? null

  log('version resolution')
  log(`  package.json      ${local}`)
  log(`  npm latest        ${published ?? '(none)'}`)

  let chosen
  if (explicit !== undefined) {
    if (!parseSemver(explicit)) fail(`--version ${explicit} is not x.y.z`)
    chosen = explicit
    log(`  requested         ${chosen} (--version)`)
  } else {
    // Bump from whichever is higher, so a stale working tree can never publish
    // below what the registry already serves.
    const base = published !== null && compareSemver(published, local) > 0 ? published : local
    chosen = nextPatch(base)
    if (chosen === null) fail(`cannot derive a next patch from ${base}`)
    log(`  derived           ${chosen} (${base} + 1 patch)`)
  }

  if (published !== null && compareSemver(chosen, published) <= 0) {
    fail(`${chosen} is not newer than the published ${published}; npm would reject it`)
  }
  if (tryRun('git', ['rev-parse', '--verify', '--quiet', `refs/tags/v${chosen}`]) !== null) {
    fail(`tag v${chosen} already exists locally; pick another version`)
  }
  return chosen
}
/* ---------------------------------------------------------------- *
 * 2. The local gate
 * ---------------------------------------------------------------- */

/**
 * Everything that must be true before anything leaves this machine.
 *
 * The pieces are already individual scripts; running them here rather than
 * trusting a human to remember is the whole point of a scheduled release. The
 * order is cheapest-first so a typo fails in seconds, not after a build.
 */
function gate() {
  log('\nlocal gate')
  run(process.execPath, [join(ROOT, 'scripts', 'validate-submission.mjs')])
  run('npm', ['run', 'typecheck'])
  run('npm', ['run', 'build'])
  // `npm run test` rather than `npm exec vitest`: under shell:true the latter
  // concatenates unquoted args and resolves the binary relative to the wrong
  // directory. The script entry is what a human would type anyway.
  run('npm', ['run', 'test'])
  run(process.execPath, [join(ROOT, 'scripts', 'check-locale-literals.mjs')])
  run(process.execPath, [join(ROOT, 'scripts', 'publish-checklist.mjs')])
}

/* ---------------------------------------------------------------- *
 * 3. Bump, commit, tag, push
 * ---------------------------------------------------------------- */

/**
 * Write the version into BOTH manifests and commit them as one change.
 *
 * npm's own `npm version` would do part of this, but it also creates its own
 * tag and commit message, and it touches only package.json unless asked. The
 * lockfile has to move too: a lockfile stuck on the old version is how a
 * `npm ci` in a consumer ends up installing something else.
 */
function bumpAndTag(version) {
  log('\nbump, commit, tag')
  const pkgPath = join(ROOT, 'package.json')
  const lockPath = join(ROOT, 'package-lock.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  if (pkg.version === version) {
    log(`  package.json already at ${version}`)
  } else {
    run('npm', ['version', version, '--no-git-tag-version', '--allow-same-version'], { mutating: true })
  }
  // npm version rewrites package.json and the lockfile's root entry; the nested
  // "" entry inside packages{} is what a consumer actually reads, so assert it.
  // A warning here would be a bug that ships: `npm ci` in a consumer resolves the
  // nested "" entry, so a lockfile left at the old number installs the old package
  // while package.json claims the new one. Repair it, then assert.
  let lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  if (lock?.packages?.['']?.version !== version || lock?.version !== version) {
    log(`  repairing package-lock (root ${lock?.version}, packages[""] ${lock?.packages?.['']?.version})`)
    if (!DRY) {
      lock.version = version
      lock.packages[''].version = version
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`, 'utf8')
      lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    }
  }
  const lockRoot = lock?.packages?.['']?.version
  if (!DRY && lockRoot !== version) {
    fail(`package-lock packages[""].version is ${lockRoot} after repair, expected ${version}`)
  }
  run('git', ['add', '-A'], { mutating: true })
  const staged = tryRun('git', ['diff', '--cached', '--name-only'])
  if ((staged ?? '') !== '') {
    run('git', ['commit', '-m', `chore(release): v${version}`], { mutating: true })
  } else {
    log('  nothing to commit (already at this version)')
  }
  run('git', ['tag', '-a', `v${version}`, '-m', `v${version}`], { mutating: true })
}

/** Push the current branch and the new tag. Never forced. */
function pushBranchAndTag(version) {
  log('\npush')
  const branch = (tryRun('git', ['rev-parse', '--abbrev-ref', 'HEAD']) ?? '').trim()
  if (branch === '' || branch === 'HEAD') fail('detached HEAD: check out a branch before releasing')
  run('git', ['push', 'origin', `HEAD:refs/heads/${branch}`], { mutating: true, timeout: 300000 })
  run('git', ['push', 'origin', `refs/tags/v${version}`], { mutating: true, timeout: 300000 })
}
/* ---------------------------------------------------------------- *
 * 4. npm
 * ---------------------------------------------------------------- */

/**
 * Publish to the public registry.
 *
 * `--registry` is explicit on purpose: ~/.npmrc may point at a read-only mirror
 * (registry.npmmirror.com), and against that host publish answers ENEEDAUTH,
 * which reads like a credentials problem and is really a wrong destination.
 */

/** The shape of npm's web-auth URL. Masked in pretty output, verbatim in --json. */
const NPM_AUTH_URL = /https:\/\/www\.npmjs\.com\/auth\/cli\/[0-9a-f-]{36}/

/**
 * Run `npm publish` and classify the outcome instead of throwing.
 *
 * `--browser=false` stops npm from launching its own browser, and `--json` keeps
 * the auth URL unmasked: the default output renders it as
 * https://www.npmjs.com/auth/cli/*** which cannot be opened by anyone.
 */
function tryPublishJson() {
  try {
    execFileSync(
      'npm',
      ['publish', '--registry', 'https://registry.npmjs.org/', '--access', 'public', '--browser=false', '--json'],
      {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: NEEDS_SHELL,
        timeout: 900000,
      },
    )
    return { ok: true, authUrl: null, output: '' }
  } catch (error) {
    const output = `${error?.stdout ?? ''}\n${error?.stderr ?? ''}`
    return { ok: false, authUrl: (output.match(NPM_AUTH_URL) ?? [])[0] ?? null, output }
  }
}

/**
 * Hand a security-key challenge to a human.
 *
 * npm offers only WebAuthn for 2FA -- there is no TOTP code to compute -- and
 * the verification dialog belongs to the OS, not the page. So a scheduled run
 * cannot clear it, and this deliberately delegates rather than pretending:
 * scripts/npm-2fa-publish.mjs opens the URL and waits for the key touch.
 *
 * A run that reaches here is a manual release. Unattended releases use
 * .github/workflows/release.yml, where OIDC replaces the prompt entirely.
 */
function delegateToSecurityKeyHelper(authUrl) {
  log(`  the registry wants a security key: ${authUrl}`)
  log('  handing off to scripts/npm-2fa-publish.mjs (it opens the page and waits)')
  try {
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'npm-2fa-publish.mjs')], {
      cwd: ROOT,
      stdio: 'inherit',
      timeout: 1200000,
    })
  } catch {
    fail('npm-2fa-publish.mjs did not complete; the security key was not approved')
  }
}

function publishNpm(version) {
  if (SKIP_NPM) {
    log('\nnpm publish: skipped (--skip-npm)')
    return
  }
  log('\nnpm publish')
  if (tryRun('npm', ['view', `${PKG}@${version}`, 'version']) !== null) {
    fail(`${PKG}@${version} is already on the registry`)
  }
  if (DRY) {
    log('  (dry) npm publish --registry https://registry.npmjs.org/ --access public')
  } else {
    const attempt = tryPublishJson()
    if (!attempt.ok) {
      // No URL means a real failure (permissions, network, name taken). A URL
      // means the only thing missing is a key touch.
      if (attempt.authUrl === null) {
        fail(`npm publish failed:\n${attempt.output.trim()}`)
      }
      delegateToSecurityKeyHelper(attempt.authUrl)
    }
  }
  const confirmed = tryRun('npm', ['view', `${PKG}@${version}`, 'version'])
  if (!DRY && confirmed !== version) {
    fail(`publish reported success but the registry does not serve ${version} yet`)
  }
}

/* ---------------------------------------------------------------- *
 * 5. GitHub Release (the artifact the marketplace points at)
 * ---------------------------------------------------------------- */

/**
 * Create the release and attach the packed tarball.
 *
 * The marketplace entry's `tarball` field is what an installer downloads, so
 * this artifact is the actual link between npm and the market: npm serves the
 * package, the release serves the same bits under a stable URL, and the entry
 * names it. Packing with `npm pack` (not `git archive`) keeps that identity --
 * the tarball carries whatever `files` and `prepack` say, exactly like the
 * published package.
 */
function githubRelease(version) {
  log('\nGitHub Release')
  const packed = run('npm', ['pack', '--json'], { mutating: DRY ? false : true })
  let filename
  if (DRY) {
    filename = `${PKG}-${version}.tgz`
    log(`  (dry) will attach ${filename}`)
  } else {
    try {
      // `prepack` (tsdown) prints build logs before npm's JSON; take the trailing
      // JSON object/array instead of parsing the whole stdout.
      const jsonStart = packed.search(/(?:^|\n)\s*[\[{]/g)
      const match = /(?:^|\n)(\s*(?:\[\s*\{[\s\S]*\}\s*\]|\{[\s\S]*\})\s*)$/.exec(packed)
      const parsed = JSON.parse(match ? match[1] : packed.slice(jsonStart < 0 ? 0 : jsonStart))
      // npm 12 keys pack results by package name. Older versions return an array.
      filename = (parsed?.[PKG] ?? parsed?.[0])?.filename
    } catch {
      fail('npm pack did not report a filename')
    }
    if (!filename || !existsSync(join(ROOT, filename))) {
      fail(`npm pack said ${String(filename)} but the file is not there`)
    }
    log(`  packed ${filename}`)
  }

  run('gh', [
    'release', 'create', `v${version}`, join(ROOT, filename),
    '--repo', `${OWNER}/${REPO}`,
    '--title', `v${version}`,
    '--notes', `Release v${version}. Published to npm as ${PKG}@${version}.`,
  ], { mutating: true, timeout: 600000 })

  return `https://github.com/${OWNER}/${REPO}/releases/download/v${version}/${PKG}-${version}.tgz`
}
/* ---------------------------------------------------------------- *
 * 6. Marketplace
 * ---------------------------------------------------------------- */

/**
 * Point the entry at this release, then open the PR that carries it.
 *
 * The entry is a YAML file in the market repository, and the only field that
 * changes between releases is `tarball` -- the URL an installer downloads. Rewrite
 * it in place (rather than regenerating the file) so the curated description, the
 * icon and the category stay exactly as reviewed.
 *
 * The PR is opened against upstream from the fork: pushing straight to upstream
 * is a 403, and a branch name carrying the version makes each release a distinct
 * PR instead of appending commits to one long-lived branch.
 */
function marketplace(marketDir, version, tarballUrl) {
  if (SKIP_MARKET) {
    log('\nmarketplace: skipped (--skip-market)')
    return null
  }
  log('\nmarketplace entry')
  const entryPath = join(marketDir, 'data', 'plugins', ENTRY)
  const branch = `market/${REPO}-${version}`

  // Start from UPSTREAM, not the fork. The fork's main lags by hundreds of
  // entries (11137 vs 11519 on 2026-12-02), so a branch cut from the fork can
  // simply not contain this file -- and a PR built on a stale tree re-adds
  // other people's deletions. Fetch upstream, then branch off upstream/main.
  const hasUpstream = (tryRun('git', ['remote', 'get-url', 'upstream'], { cwd: marketDir }) ?? '') !== ''
  if (!hasUpstream) {
    run('git', ['remote', 'add', 'upstream', `https://github.com/${MARKET_UPSTREAM}.git`], {
      cwd: marketDir,
      mutating: true,
    })
  }
  run('git', ['fetch', 'upstream', '--quiet'], { cwd: marketDir, mutating: true, timeout: 300000 })
  run('git', ['checkout', '-B', branch, 'upstream/main'], { cwd: marketDir, mutating: true })

  if (!existsSync(entryPath)) {
    fail(`marketplace entry not found on upstream/main: ${ENTRY}\n  The fork may have it under a different path, or it was removed upstream.`)
  }

  const before = readFileSync(entryPath, 'utf8')
  const after = before.replace(/^tarball:.*$/m, `tarball: ${tarballUrl}`)
  if (after === before) {
    log('  entry already points at this release')
    return null
  }
  if (!/^tarball:.*$/m.test(before)) {
    fail(`entry has no tarball line to update; add one pointing at ${tarballUrl}`)
  }

  if (DRY) {
    // Report the pending change, not 'no change needed': a dry run that always
    // claims the entry is current tells the operator the opposite of the truth.
    log(`  (dry) would set tarball: ${tarballUrl}`)
    log(`  (dry) current tarball: ${(/^tarball:\s*(.*)$/m.exec(before)?.[1] ?? '(none)').trim()}`)
    return `dry-run: would update ${ENTRY}`
  }
  // Written through a temp file so a failed write cannot leave a half entry.
  const tmp = `${entryPath}.tmp`
  writeFileSync(tmp, after, 'utf8')
  renameSync(tmp, entryPath)

  run('git', ['add', `data/plugins/${ENTRY}`], { cwd: marketDir, mutating: true })
  run('git', ['commit', '-m', `Update ${OWNER}/${REPO} to v${version}`], { cwd: marketDir, mutating: true })
  run('git', ['push', 'origin', `${branch}:refs/heads/${branch}`], { cwd: marketDir, mutating: true, timeout: 300000 })

  // Reuse an open PR for this branch instead of failing on a duplicate.
  const existing = tryRun('gh', [
    'pr', 'list', '--repo', MARKET_UPSTREAM, '--head', `${OWNER}:${branch}`,
    '--state', 'open', '--json', 'number', '--jq', '.[0].number',
  ])
  let prUrl
  if (existing) {
    prUrl = `https://github.com/${MARKET_UPSTREAM}/pull/${existing}`
    log(`  refreshed existing PR ${prUrl}`)
  } else {
    const created = run('gh', [
      'pr', 'create', '--repo', MARKET_UPSTREAM,
      '--head', `${OWNER}:${branch}`, '--base', 'main',
      '--title', `Update ${OWNER}/${REPO} to v${version}`,
      '--body', `Points the entry at ${PKG}@${version} (npm) via the v${version} release tarball.`,
    ], { cwd: marketDir, mutating: true, timeout: 300000 })
    prUrl = String(created).trim().split('\n').pop() ?? ''
  }
  return prUrl
}

/* ---------------------------------------------------------------- *
 * main
 * ---------------------------------------------------------------- */

function main() {
  log(`release-and-market${DRY ? ' (dry run)' : ''}`)
  log(`repo ${OWNER}/${REPO}`)

  const version = resolveVersion()
  gate()
  bumpAndTag(version)
  pushBranchAndTag(version)
  publishNpm(version)
  const tarballUrl = githubRelease(version)

  let marketDir
  if (!SKIP_MARKET) {
    marketDir = argOf('--market-dir') ?? process.env.DSH_MARKET_DIR
    if (!marketDir) fail('marketplace repo path not given; pass --market-dir or set DSH_MARKET_DIR')
    if (!existsSync(join(marketDir, '.git'))) fail(`not a git checkout: ${marketDir}`)
  }
  const prUrl = marketDir ? marketplace(marketDir, version, tarballUrl) : null

  log('\n================ summary ================')
  log(`  version   ${version}`)
  log(`  npm       ${SKIP_NPM ? 'skipped' : `${PKG}@${version}`}`)
  log(`  tarball   ${tarballUrl}`)
  log(`  market PR ${prUrl ?? (SKIP_MARKET ? 'skipped' : 'no change needed')}`)
  log('=========================================')
}

main()
