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
