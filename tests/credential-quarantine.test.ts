import { mkdtempSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CORE_AUTH_COOKIE_NAMES,
  clearBrowserCredentials,
  clearCredentialCache,
  clearQuarantinedBrowserCredentials,
  hasBrowserCredentials,
  hasQuarantinedBrowserCredentials,
  invalidateCredentialCache,
  loadDoubaoCredentials,
  restoreBrowserCredentials,
  saveBrowserCredentials,
} from '../src/doubao-auth.ts'

function fullJar(): Map<string, string> {
  const pairs = new Map<string, string>()
  for (const name of CORE_AUTH_COOKIE_NAMES) pairs.set(name, 'value-' + name)
  return pairs
}

describe('revoked session is quarantined, not destroyed', () => {
  let home: string
  let savedProfile: string | undefined
  let savedHome: string | undefined

  beforeEach(() => {
    savedProfile = process.env.USERPROFILE
    savedHome = process.env.HOME
    home = mkdtempSync(join(tmpdir(), 'dsh-quarantine-'))
    process.env.USERPROFILE = home
    process.env.HOME = home
    invalidateCredentialCache()
  })

  afterEach(() => {
    if (savedProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedProfile
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    rmSync(home, { recursive: true, force: true })
    invalidateCredentialCache()
  })

  it('parks the session and reports signed-out while it is parked', () => {
    saveBrowserCredentials(fullJar())
    expect(hasBrowserCredentials()).toBe(true)

    clearCredentialCache()

    // The contract the delete was protecting: every normal read says "log in".
    expect(hasBrowserCredentials()).toBe(false)
    expect(loadDoubaoCredentials({ force: true }).ok).toBe(false)
    // The contract it was NOT protecting: the copy is still on disk.
    expect(hasQuarantinedBrowserCredentials()).toBe(true)
  })

  it('restores the parked session intact', () => {
    saveBrowserCredentials(fullJar())
    const before = loadDoubaoCredentials({ force: true })
    clearCredentialCache()

    expect(restoreBrowserCredentials()).toBe(true)
    const after = loadDoubaoCredentials({ force: true })
    expect(after.ok).toBe(true)
    expect(after.header).toBe(before.header)
  })

  it('leaves nothing parked for a fresh sign-in to collide with', () => {
    saveBrowserCredentials(fullJar())
    clearCredentialCache()
    expect(hasQuarantinedBrowserCredentials()).toBe(true)

    saveBrowserCredentials(fullJar())
    // Otherwise 「恢复上次登录」 could silently switch accounts.
    expect(hasQuarantinedBrowserCredentials()).toBe(false)
  })

  it('reports false when nothing is parked', () => {
    expect(restoreBrowserCredentials()).toBe(false)
    expect(hasQuarantinedBrowserCredentials()).toBe(false)
    // No throw when the live file is also absent.
    expect(() => clearBrowserCredentials()).not.toThrow()
    expect(() => clearQuarantinedBrowserCredentials()).not.toThrow()
  })

  it('a second revocation replaces the first parked copy', () => {
    saveBrowserCredentials(fullJar())
    clearCredentialCache()
    const first = hasQuarantinedBrowserCredentials()
    saveBrowserCredentials(fullJar())
    clearCredentialCache()
    expect(first).toBe(true)
    expect(hasQuarantinedBrowserCredentials()).toBe(true)
    // Exactly one parked file, so there is no history to choose from.
    const parked = join(home, '.dsh', 'doubao-credentials-browser.dpapi.dead')
    expect(existsSync(parked)).toBe(true)
  })

  it('keeps a parked session when there is nothing live to revoke', () => {
    // A no-op revoke must not consume the recovery copy: the card may call
    // this while already signed out, and discarding it would take away the one
    // thing 「恢复上次登录」 needs.
    saveBrowserCredentials(fullJar())
    clearCredentialCache()
    expect(hasQuarantinedBrowserCredentials()).toBe(true)

    clearBrowserCredentials()

    expect(hasQuarantinedBrowserCredentials()).toBe(true)
  })

  it('parks the bytes even when the live file is still readable', () => {
    // Guards the copy-then-delete branch: whatever the filesystem does with a
    // rename, the sealed bytes must end up in the parked file rather than
    // vanishing with the live one.
    saveBrowserCredentials(fullJar())
    const before = loadDoubaoCredentials({ force: true })
    expect(before.ok).toBe(true)

    clearCredentialCache()

    expect(restoreBrowserCredentials()).toBe(true)
    const after = loadDoubaoCredentials({ force: true })
    expect(after.ok).toBe(true)
    expect(after.header).toBe(before.header)
  })

  it('does not consume the parked session when only cookies rotated', () => {
    // A rotated `x-ms-token` is a background refresh, not a sign-in. Writing
    // it with the default options used to clear the quarantine, which threw
    // away the only copy 「恢复上次登录」 could offer.
    saveBrowserCredentials(fullJar())
    clearCredentialCache()
    expect(hasQuarantinedBrowserCredentials()).toBe(true)

    const rotated = fullJar()
    rotated.set(CORE_AUTH_COOKIE_NAMES[0]!, 'rotated')
    saveBrowserCredentials(rotated, { keepQuarantine: true })

    expect(hasQuarantinedBrowserCredentials()).toBe(true)
    expect(hasBrowserCredentials()).toBe(true)
  })
})
