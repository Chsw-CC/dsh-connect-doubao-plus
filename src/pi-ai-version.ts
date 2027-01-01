/**
 * Runtime guard for the host-provided `@earendil-works/pi-ai` peer.
 *
 * The plugin declares the peer range in package.json, but Node resolution can
 * still land on a different copy: another plugin installed in the same DSH
 * profile may hoist an older pi-ai to the profile root. When that happens the
 * plugin and the Harness disagree about the context shape they exchange, and
 * the failure surfaces later as an opaque provider error. Checking the copy we
 * actually resolved turns that into an actionable message at adapter assembly
 * time.
 *
 * @module dsh-connect-doubao-plus/pi-ai-version
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PI_AI_PACKAGE = '@earendil-works/pi-ai'
export const PI_AI_VERSION_RANGE = '>=0.85.0 <0.88.0 || >=1.1.0 <2.0.0'

/**
 * Whether a concrete pi-ai version falls inside the declared peer range.
 *
 * The range has two supported lines: 0.85–0.87 and 1.1–1.x. Prerelease and
 * build suffixes are ignored for this check: a prerelease of a supported line
 * is closer to that line than to an unsupported one.
 */
export function isSupportedPiAiVersion(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim())
  if (match === null) return false
  const [, majorText = '', minorText = ''] = match
  const major = Number(majorText)
  const minor = Number(minorText)
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return false
  if (major === 0) return minor >= 85 && minor < 88
  return major === 1 && minor >= 1
}

/**
 * Walk up from `directory` until a package manifest named
 * {@link PI_AI_PACKAGE} is found; return its version, or undefined.
 * Split out so the rejection paths are testable with controlled fixtures
 * (CodeRabbit full-review round 6).
 */
export function findPiAiVersionIn(directory: string): string | undefined {
  let dir = directory
  while (true) {
    try {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        name?: unknown
        version?: unknown
      }
      if (manifest.name === PI_AI_PACKAGE && typeof manifest.version === 'string') {
        return manifest.version
      }
    } catch {
      // No readable manifest at this level; keep walking up.
    }
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Read the version of the pi-ai copy this module resolves at runtime.
 *
 * `import.meta.resolve` resolves the same way the adapter's static imports do,
 * including profile-level hoisting. pi-ai does not export `./package.json`, so
 * walk up from the resolved entry point until the package manifest is found.
 */
export function resolvedPiAiVersion(): string | undefined {
  let resolved: string
  try {
    resolved = import.meta.resolve(PI_AI_PACKAGE)
  } catch {
    return undefined
  }
  let directory: string
  try {
    directory = dirname(fileURLToPath(resolved))
  } catch {
    return undefined
  }
  return findPiAiVersionIn(directory)
}

/** The user-facing explanation for an unsupported resolved version. */
export function unsupportedPiAiVersionMessage(version: string): string {
  return `dsh-connect-doubao-plus: resolved ${PI_AI_PACKAGE}@${version}, but this plugin requires ${PI_AI_VERSION_RANGE}. `
    + 'Another plugin dependency may be shadowing the copy provided by DeepSeek Harness. '
    + 'Install a supported version (for example @earendil-works/pi-ai@1.11.0) in the DSH profile so it resolves at the profile root, then restart DeepSeek Harness.'
}

/**
 * Pure assertion core: undefined → "cannot determine", unsupported → the
 * recovery message, supported → the version. Split out so BOTH rejection
 * branches are covered by tests without needing a hoisted bad copy installed
 * (CodeRabbit full-review round 6).
 */
export function assertPiAiVersion(version: string | undefined): string {
  if (version === undefined) {
    throw new Error(
      `dsh-connect-doubao-plus: cannot determine the resolved ${PI_AI_PACKAGE} version; expected ${PI_AI_VERSION_RANGE}. `
      + 'Make sure the DeepSeek Harness host provides this peer dependency.',
    )
  }
  if (!isSupportedPiAiVersion(version)) {
    throw new Error(unsupportedPiAiVersionMessage(version))
  }
  return version
}

/** Throw a clear error unless the resolved pi-ai copy is supported. */
export function assertSupportedPiAiVersion(): string {
  return assertPiAiVersion(resolvedPiAiVersion())
}
