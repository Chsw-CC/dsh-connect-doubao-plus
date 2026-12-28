import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  PI_AI_VERSION_RANGE,
  assertSupportedPiAiVersion,
  assertPiAiVersion,
  findPiAiVersionIn,
  isSupportedPiAiVersion,
  resolvedPiAiVersion,
  unsupportedPiAiVersionMessage,
} from '../src/pi-ai-version.ts'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  peerDependencies?: Record<string, string>
}

describe('pi-ai version guard', () => {
  it('matches the peer range declared in package.json', () => {
    expect(PI_AI_VERSION_RANGE).toBe(manifest.peerDependencies?.['@earendil-works/pi-ai'])
  })

  it.each([
    '0.85.0',
    '0.87.1',
    '1.1.0',
    '1.10.0',
    '1.11.0',
    '1.99.0',
    '1.11.0-rc.1',
  ])('accepts supported version %s', (version) => {
    expect(isSupportedPiAiVersion(version)).toBe(true)
  })

  it.each([
    '0.82.1',
    '0.84.9',
    '0.88.0',
    '1.0.9',
    '2.0.0',
    '',
    'not-a-version',
  ])('rejects unsupported version %s', (version) => {
    expect(isSupportedPiAiVersion(version)).toBe(false)
  })

  it('reads the version of the copy Node resolves', () => {
    const version = resolvedPiAiVersion()
    expect(version).toBeTruthy()
    expect(isSupportedPiAiVersion(version ?? '')).toBe(true)
    expect(assertSupportedPiAiVersion()).toBe(version)
  })

  it('explains both the resolved version and the supported range', () => {
    const message = unsupportedPiAiVersionMessage('0.82.1')
    expect(message).toContain('@earendil-works/pi-ai@0.82.1')
    expect(message).toContain(PI_AI_VERSION_RANGE)
    expect(message).toContain('restart DeepSeek Harness')
  })
})

describe('assertPiAiVersion rejection paths', () => {
  // The success-path test above only exercises the INSTALLED (supported)
  // copy. Deleting either rejection branch of the assertion must fail a
  // test here (CodeRabbit full-review round 6).
  it('throws for an unsupported resolved version', () => {
    expect(() => assertPiAiVersion('0.82.1')).toThrow(/@earendil-works\/pi-ai@0\.82\.1/)
    expect(() => assertPiAiVersion('0.82.1')).toThrow(/restart DeepSeek Harness/)
    expect(() => assertPiAiVersion('0.88.0')).toThrow(PI_AI_VERSION_RANGE)
  })

  it('throws when the resolved version cannot be read', () => {
    expect(() => assertPiAiVersion(undefined)).toThrow(/cannot determine/)
    expect(() => assertPiAiVersion(undefined)).toThrow(PI_AI_VERSION_RANGE)
  })

  it('returns a supported version unchanged', () => {
    expect(assertPiAiVersion('1.11.0')).toBe('1.11.0')
    expect(assertPiAiVersion('0.85.0')).toBe('0.85.0')
  })
})

describe('findPiAiVersionIn', () => {
  const cleanup: string[] = []
  afterEach(() => {
    for (const dir of cleanup.splice(0)) {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* best effort */ }
    }
  })

  it('finds the manifest by walking up from a nested entry point', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-ai-manifest-'))
    cleanup.push(root)
    mkdirSync(join(root, 'dist', 'api'), { recursive: true })
    writeFileSync(join(root, 'package.json'), JSON.stringify({
      name: '@earendil-works/pi-ai',
      version: '0.82.1',
    }), 'utf8')
    expect(findPiAiVersionIn(join(root, 'dist', 'api'))).toBe('0.82.1')
  })

  it('returns undefined when no manifest matches anywhere up the chain', () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-ai-empty-'))
    cleanup.push(root)
    mkdirSync(join(root, 'nested'), { recursive: true })
    // A manifest for a DIFFERENT package must not match.
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'some-other-pkg', version: '1.0.0' }), 'utf8')
    expect(findPiAiVersionIn(join(root, 'nested'))).toBeUndefined()
  })
})
