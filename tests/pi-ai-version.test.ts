import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import {
  PI_AI_VERSION_RANGE,
  assertSupportedPiAiVersion,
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
