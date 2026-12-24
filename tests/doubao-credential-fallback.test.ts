/**
 * Unit tests for the gateway credential fallback (doubao-credential-fallback).
 * Uses a temp identity file + DOUBAO_GW_DATA_DIR so no real gateway state is
 * touched. Cookie values here are synthetic; nothing is sent anywhere.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  GATEWAY_CREDENTIAL_SOURCE,
  gatewayDataDir,
  gatewayWebCredentials,
} from '../src/doubao-credential-fallback.ts'

const savedEnv = { ...process.env }
let dataDir: string
let configFile: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'gw-fallback-'))
  process.env.DOUBAO_GW_DATA_DIR = dataDir
  // Isolate from the real ~/.dsh/doubao-gw.json (which may carry a dataDir on
  // a machine where the companion gateway is configured).
  configFile = join(mkdtempSync(join(tmpdir(), 'gw-cfg-')), 'doubao-gw.json')
  writeFileSync(configFile, '{}', 'utf8')
  process.env.DOUBAO_GW_CONFIG = configFile
})

afterEach(() => {
  process.env = { ...savedEnv }
  rmSync(dataDir, { recursive: true, force: true })
})

function writeIdentity(cookie: string): void {
  writeFileSync(join(dataDir, 'identity.json'), JSON.stringify({ cookie, ua: 'test-ua' }), 'utf8')
}

describe('gatewayWebCredentials', () => {
  it('is unavailable without DOUBAO_GW_DATA_DIR or config dataDir', () => {
    delete process.env.DOUBAO_GW_DATA_DIR
    const r = gatewayWebCredentials()
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('dataDir')
  })

  it('reports a missing identity file', () => {
    const r = gatewayWebCredentials()
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('identity.json')
  })

  it('derives credentials from the gateway identity (source marker)', () => {
    writeIdentity('sessionid=abc; sessionid_ss=def; ttwid=tok')
    const r = gatewayWebCredentials()
    expect(r.ok).toBe(true)
    expect(r.credentials?.ok).toBe(true)
    expect(r.credentials?.pairs.get('sessionid')).toBe('abc')
    expect(r.credentials?.header).toContain('sessionid=abc')
    expect(r.identityFile).toContain('identity.json')
    expect(GATEWAY_CREDENTIAL_SOURCE).toBe('gateway-fallback')
  })

  it('rejects an identity without the session-core cookies', () => {
    writeIdentity('ttwid=tok; foo=bar')
    const r = gatewayWebCredentials()
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('sessionid')
  })

  it('reports an unreadable identity file', () => {
    writeFileSync(join(dataDir, 'identity.json'), 'not json', 'utf8')
    const r = gatewayWebCredentials()
    expect(r.ok).toBe(false)
    expect(r.reason).toContain('不可读')
  })

  it('gatewayDataDir prefers DOUBAO_GW_DATA_DIR over the config file', () => {
    expect(gatewayDataDir()).toBe(dataDir)
  })
})
