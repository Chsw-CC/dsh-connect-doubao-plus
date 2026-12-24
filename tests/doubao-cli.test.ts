/**
 * Unit tests for the Doubao CLI lifecycle module (doubao-cli.ts).
 *
 * These assert SHAPE only — whether the CLI happens to be installed / logged in
 * on the host varies, so `installed` / `loggedIn` are not asserted. The install
 * and login side effects (npm install, `doubao login`) are never triggered here.
 */
import { describe, expect, it } from 'vitest'

import {
  DOUBAO_CLI_PACKAGE,
  cancelCliLogin,
  cliInstallHint,
  cliInstallStatus,
  cliPlatformLabel,
  cliStatus,
  npmGlobalBinDir,
  npmGlobalNeedsElevation,
  npmInstallArgs,
  npmInstallPreflight,
} from '../src/doubao-cli.ts'

describe('doubao-cli constants', () => {
  it('names the official CLI package', () => {
    expect(DOUBAO_CLI_PACKAGE).toBe('@bytedance/doubao-cli')
  })
})

describe('platform adaptation', () => {
  it('cliPlatformLabel returns a non-empty platform/arch label', () => {
    const label = cliPlatformLabel()
    expect(typeof label).toBe('string')
    expect(label.length).toBeGreaterThan(0)
    // Must name one of the supported OS families and an arch.
    expect(/Windows|macOS|Linux/.test(label)).toBe(true)
  })

  it('cliInstallHint leads with the npm install command and names the package', () => {
    const hint = cliInstallHint()
    expect(hint).toContain(`npm i -g ${DOUBAO_CLI_PACKAGE}`)
    expect(hint).toContain('doubao login')
  })
})

describe('npm install preflight (official doc checks)', () => {
  it('install args pin the official registry and the -g flag', () => {
    const args = npmInstallArgs()
    expect(args).toContain('install')
    expect(args).toContain('-g')
    expect(args).toContain(DOUBAO_CLI_PACKAGE)
    expect(args).toContain('--registry=https://registry.npmjs.org/')
  })

  it('preflight passes on this host when node >= 18 and platform is supported', () => {
    // The suite runs on the CI matrix (win/ubuntu x64, darwin arm64) — all
    // supported combos — with node >= 18.
    expect(npmInstallPreflight()).toBeNull()
  })

  it('global bin dir resolves and elevation matches writability on Windows', () => {
    const bin = npmGlobalBinDir()
    expect(typeof bin).toBe('string')
    if (process.platform === 'win32') {
      // npm's default global location is per-user: no elevation.
      expect(bin).toContain('npm')
      expect(npmGlobalNeedsElevation()).toBe(false)
    }
  })
})

describe('cliStatus', () => {
  it('returns a well-formed status view regardless of host state', () => {
    const status = cliStatus()
    expect(status.ok).toBe(true)
    expect(typeof status.installed).toBe('boolean')
    expect(status.version === null || typeof status.version === 'string').toBe(true)
    expect(typeof status.loggedIn).toBe('boolean')
    expect(status.userId === null || typeof status.userId === 'string').toBe(true)
    // detail is null when logged in, a string otherwise.
    if (!status.loggedIn) {
      expect(typeof status.detail === 'string' || status.detail === null).toBe(true)
    }
  })
})

describe('cliInstallStatus', () => {
  it('returns a well-formed install view', () => {
    const install = cliInstallStatus()
    expect(['idle', 'installing', 'done', 'error']).toContain(install.state)
    expect(typeof install.installed).toBe('boolean')
    expect(typeof install.log).toBe('string')
    expect(install.error === null || typeof install.error === 'string').toBe(true)
  })
})

describe('cancelCliLogin', () => {
  it('is safe to call with no login in flight', () => {
    expect(() => cancelCliLogin()).not.toThrow()
  })
})
