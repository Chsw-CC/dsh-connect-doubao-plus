/**
 * The manifest is what every install path reads first.
 *
 * A merge once dropped `name`/`displayName`/`description` from package.json
 * while leaving a valid `version`; nothing failed until the built tarball was
 * handed to `dsh plugin add`, which refused it with
 * `ERR_PNPM_MISSING_PACKAGE_NAME`. A gate that reads the same file the installer
 * reads turns that into a red test instead of a broken release.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as Record<string, unknown>

describe('package.json identity', () => {
  it('names the plugin by its installed id', () => {
    // Must match the directory name and the id in cordis.patch.yml, or the host
    // loads the entry under a name nothing else agrees with.
    expect(manifest.name).toBe('dsh-connect-doubao-plus')
  })

  it('keeps a human-facing name and a description', () => {
    expect(typeof manifest.displayName).toBe('string')
    expect((manifest.displayName as string).length).toBeGreaterThan(0)
    expect(typeof manifest.description).toBe('string')
    expect((manifest.description as string).length).toBeGreaterThan(20)
  })

  it('declares a semver version', () => {
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/)
  })

  it('declares engines.dsh covering 0.3 and 0.4 (including prereleases)', () => {
    // DSH checks engines.dsh against the exact running version, including the
    // prerelease suffix (0.3.0-rc.5 / 0.4.0-rc.1). When engines.dsh is present
    // it alone decides compatibility; peerDependencies become advisory.
    const engines = manifest.engines as Record<string, unknown> | undefined
    expect(typeof engines?.dsh).toBe('string')
    const range = engines?.dsh as string
    expect(range).toMatch(/^>=0\.1\.7-rc\.1 <0\.5\.0-0$/)
    const peers = manifest.peerDependencies as Record<string, string> | undefined
    expect(peers?.['@deepseek-ai/dsh-llm-pi-ai']).toContain('>=0.4.0-alpha.1 <0.5.0-0')
    expect(peers?.['@earendil-works/pi-ai']).toContain('>=1.1.0 <2.0.0')
  })
})
