/**
 * Unit tests for the companion-gateway lifecycle resolution.
 *
 * Only the pure, side-effect-free parts are covered here: locating the bundled
 * gateway package, resolving the data dir, reading an admin token, and the
 * status line the panel renders. Spawning a real gateway is covered by the
 * manual fresh-install probe, not by the suite.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  GATEWAY_DEFAULT_PORT,
  bundledGatewayDir,
  gatewayLifecycleStatusLine,
  readAdminTokenFrom,
  resolveGatewayDataDir,
} from '../src/doubao-gateway-lifecycle.ts'

const saved = { ...process.env }
let sandbox: string

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), 'gw-lifecycle-'))
  process.env.USERPROFILE = sandbox
  process.env.HOME = sandbox
  delete process.env.DOUBAO_GW_DATA_DIR
  delete process.env.DOUBAO_GW_CONFIG
  delete process.env.DOUBAO_GW_URL
})

afterEach(() => {
  process.env = { ...saved }
  rmSync(sandbox, { recursive: true, force: true })
})

describe('bundledGatewayDir', () => {
  it('finds the gateway package shipped with this repo', () => {
    // The suite runs from the repo root, where gateway/doubao_gw/cli.py exists.
    expect(bundledGatewayDir()).not.toBeNull()
    expect(existsSync(join(bundledGatewayDir() as string, 'doubao_gw', 'cli.py'))).toBe(true)
  })
})

describe('resolveGatewayDataDir', () => {
  it('creates and returns the user-level default when nothing is configured', () => {
    const dir = resolveGatewayDataDir()
    expect(dir).toBe(join(sandbox, '.dsh', 'doubao-gw'))
    expect(existsSync(dir)).toBe(true)
  })

  it('prefers DOUBAO_GW_DATA_DIR over the default', () => {
    const custom = join(sandbox, 'custom-gw-data')
    process.env.DOUBAO_GW_DATA_DIR = custom
    expect(resolveGatewayDataDir()).toBe(custom)
  })

  it('prefers dataDir from the gateway config file', () => {
    const custom = join(sandbox, 'cfg-gw-data')
    const configPath = join(sandbox, 'doubao-gw.json')
    mkdirSync(join(sandbox, '.dsh'), { recursive: true })
    writeFileSync(configPath, JSON.stringify({ url: 'http://127.0.0.1:1', dataDir: custom }), 'utf8')
    process.env.DOUBAO_GW_CONFIG = configPath
    expect(resolveGatewayDataDir()).toBe(custom)
  })
})

describe('readAdminTokenFrom', () => {
  it('returns null when admin.json is absent', () => {
    expect(readAdminTokenFrom(sandbox)).toBeNull()
  })

  it('reads the token from a written admin.json', () => {
    writeFileSync(join(sandbox, 'admin.json'), JSON.stringify({ token: 'adm_test' }), 'utf8')
    expect(readAdminTokenFrom(sandbox)).toBe('adm_test')
  })

  it('returns null on a corrupt admin.json', () => {
    writeFileSync(join(sandbox, 'admin.json'), 'not json', 'utf8')
    expect(readAdminTokenFrom(sandbox)).toBeNull()
  })
})

describe('gatewayLifecycleStatusLine', () => {
  it('mentions the gateway dir, data dir, url and any detail', () => {
    const line = gatewayLifecycleStatusLine({
      gatewayDir: 'C:\\pkg\\gateway',
      dataDir: 'C:\\users\\u\\.dsh\\doubao-gw',
      url: `http://127.0.0.1:${GATEWAY_DEFAULT_PORT}`,
      initialised: false,
      reachable: false,
      action: 'start-failed',
      detail: '未找到 Python',
    })
    expect(line).toContain('C:\\pkg\\gateway')
    expect(line).toContain('.dsh')
    expect(line).toContain(String(GATEWAY_DEFAULT_PORT))
    expect(line).toContain('未找到 Python')
  })

  it('says 未找到 when the bundled gateway is missing', () => {
    const line = gatewayLifecycleStatusLine({
      gatewayDir: null,
      dataDir: 'C:\\x',
      url: 'http://127.0.0.1:1',
      initialised: false,
      reachable: false,
      action: 'start-failed',
      detail: null,
    })
    expect(line).toContain('未找到')
  })
})
