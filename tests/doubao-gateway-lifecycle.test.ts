/**
 * Unit tests for the companion-gateway lifecycle resolution.
 *
 * Only the pure, side-effect-free parts are covered here: locating the bundled
 * gateway package, resolving the data dir, reading an admin token, and the
 * status line the panel renders. Spawning a real gateway is covered by the
 * manual fresh-install probe, not by the suite.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  GATEWAY_DEFAULT_PORT,
  bundledGatewayDir,
  gatewayLifecycleStatusLine,
  isAdminToken,
  mintGatewayApiKey,
  persistGatewayConfig,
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

interface FakeGatewayState {
  accepted: Set<string>
  mintCalls: number
  modelsCalls: number
  lastMintBody: { label?: string; scopes?: string[] } | null
}

/** Minimal in-process doubao-gw: /v1/models checks keys, /admin/api/keys mints them. */
async function startFakeGateway(
  initialKeys: string[],
  adminToken = 'adm_test',
  modelsStatusOverride?: number,
): Promise<{ url: string; state: FakeGatewayState; close: () => Promise<void> }> {
  const state: FakeGatewayState = { accepted: new Set(initialKeys), mintCalls: 0, modelsCalls: 0, lastMintBody: null }
  const server: Server = createServer((req, res) => {
    const auth = req.headers.authorization ?? ''
    if (req.method === 'GET' && req.url === '/v1/models') {
      state.modelsCalls += 1
      if (modelsStatusOverride !== undefined) {
        res.writeHead(modelsStatusOverride, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      const key = auth.replace(/^Bearer\s+/i, '')
      res.writeHead(state.accepted.has(key) ? 200 : 401, { 'content-type': 'application/json' })
      res.end(JSON.stringify(state.accepted.has(key) ? { object: 'list', data: [] } : { error: { code: 'invalid_api_key' } }))
      return
    }
    if (req.method === 'POST' && req.url === '/admin/api/keys') {
      state.mintCalls += 1
      if (auth !== `Bearer ${adminToken}`) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end('{}')
        return
      }
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        state.lastMintBody = JSON.parse(raw) as { label?: string; scopes?: string[] }
        const token = `sk-doubao-${state.mintCalls}`
        state.accepted.add(token)
        res.writeHead(201, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ token, record: { prefix: token.slice(0, 14) } }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

function writeAdmin(dataDir: string, token: string): void {
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'admin.json'), JSON.stringify({ token }), 'utf8')
}

describe('isAdminToken', () => {
  it('recognises only the adm_ admin token prefix', () => {
    expect(isAdminToken('adm_abc')).toBe(true)
    expect(isAdminToken('sk-doubao-abc')).toBe(false)
    expect(isAdminToken(undefined)).toBe(false)
  })
})

describe('mintGatewayApiKey', () => {
  it('mints a local sk-doubao key through the admin API', async () => {
    const gw = await startFakeGateway([])
    try {
      expect(await mintGatewayApiKey(gw.url, 'adm_test')).toBe('sk-doubao-1')
      expect(gw.state.mintCalls).toBe(1)
      expect(gw.state.lastMintBody).toEqual({ label: 'dsh-desktop-plugin', scopes: ['models:read', 'chat:write'] })
    } finally {
      await gw.close()
    }
  })

  it('returns null for a rejected admin token and never sends a non-admin token', async () => {
    const gw = await startFakeGateway([])
    try {
      expect(await mintGatewayApiKey(gw.url, 'adm_wrong')).toBeNull()
      expect(await mintGatewayApiKey(gw.url, 'sk-doubao-1')).toBeNull()
      expect(gw.state.mintCalls).toBe(1)
    } finally {
      await gw.close()
    }
  })

  it('keeps the key when the probe fails transiently instead of minting a new one', async () => {
    const gw = await startFakeGateway(['sk-doubao-existing'], 'adm_test', 503)
    try {
      const dataDir = join(sandbox, 'gw-data')
      writeAdmin(dataDir, 'adm_test')
      const cfgPath = join(sandbox, 'doubao-gw.json')
      writeFileSync(cfgPath, JSON.stringify({ apiKey: 'sk-doubao-existing' }), 'utf8')
      process.env.DOUBAO_GW_CONFIG = cfgPath

      await persistGatewayConfig(gw.url, dataDir)
      const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
      expect(written.apiKey).toBe('sk-doubao-existing')
      expect(gw.state.mintCalls).toBe(0)
    } finally {
      await gw.close()
    }
  })

  it('honours DOUBAO_GW_KEY_FILE without shadowing it with a new apiKey', async () => {
    const gw = await startFakeGateway(['sk-doubao-from-file'])
    try {
      const dataDir = join(sandbox, 'gw-data')
      writeAdmin(dataDir, 'adm_test')
      const keyFile = join(sandbox, 'key.txt')
      writeFileSync(keyFile, 'sk-doubao-from-file\n', 'utf8')
      process.env.DOUBAO_GW_KEY_FILE = keyFile
      const cfgPath = join(sandbox, 'doubao-gw.json')
      process.env.DOUBAO_GW_CONFIG = cfgPath

      await persistGatewayConfig(gw.url, dataDir)
      const written = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown> : {}
      expect(written.apiKey).toBeUndefined()
      expect(written.key).toBeUndefined()
      expect(gw.state.mintCalls).toBe(0)
    } finally {
      delete process.env.DOUBAO_GW_KEY_FILE
      await gw.close()
    }
  })

  it('coalesces concurrent repairs into a single mint', async () => {
    const gw = await startFakeGateway([])
    try {
      const dataDir = join(sandbox, 'gw-data')
      writeAdmin(dataDir, 'adm_test')
      const cfgPath = join(sandbox, 'doubao-gw.json')
      process.env.DOUBAO_GW_CONFIG = cfgPath

      await Promise.all([
        persistGatewayConfig(gw.url, dataDir),
        persistGatewayConfig(gw.url, dataDir),
        persistGatewayConfig(gw.url, dataDir),
      ])
      expect(gw.state.mintCalls).toBe(1)
      expect(gw.state.modelsCalls).toBe(0) // empty key is 'missing' without a probe
    } finally {
      await gw.close()
    }
  })

  it('does not send the admin token when allowMint is false', async () => {
    const gw = await startFakeGateway([])
    try {
      const dataDir = join(sandbox, 'gw-data')
      writeAdmin(dataDir, 'adm_test')
      const cfgPath = join(sandbox, 'doubao-gw.json')
      writeFileSync(cfgPath, JSON.stringify({ apiKey: 'adm_test' }), 'utf8')
      process.env.DOUBAO_GW_CONFIG = cfgPath

      await persistGatewayConfig(gw.url, dataDir, { allowMint: false })
      expect(gw.state.mintCalls).toBe(0)
    } finally {
      await gw.close()
    }
  })
})

describe('persistGatewayConfig', () => {
  it('replaces an inherited admin token with a minted local api key, idempotently', async () => {
    const gw = await startFakeGateway([])
    try {
      const dataDir = join(sandbox, 'gw-data')
      writeAdmin(dataDir, 'adm_test')
      const cfgPath = join(sandbox, 'doubao-gw.json')
      writeFileSync(cfgPath, JSON.stringify({ url: 'http://127.0.0.1:1', apiKey: 'adm_test' }), 'utf8')
      process.env.DOUBAO_GW_CONFIG = cfgPath

      await persistGatewayConfig(gw.url, dataDir)
      const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
      expect(written.apiKey).toBe('sk-doubao-1')
      expect(written.url).toBe(gw.url)
      expect(written.dataDir).toBe(dataDir)
      expect(gw.state.mintCalls).toBe(1)

      // Second run: the minted key is accepted, so nothing new is created.
      await persistGatewayConfig(gw.url, dataDir)
      const again = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
      expect(again.apiKey).toBe('sk-doubao-1')
      expect(gw.state.mintCalls).toBe(1)
      // The stored admin token never reaches /v1/models; only the second run probes the minted key.
      expect(gw.state.modelsCalls).toBe(1)
    } finally {
      await gw.close()
    }
  })

  it('keeps an already working api key untouched and mints nothing', async () => {
    const gw = await startFakeGateway(['sk-doubao-existing'])
    try {
      const dataDir = join(sandbox, 'gw-data')
      writeAdmin(dataDir, 'adm_test')
      const cfgPath = join(sandbox, 'doubao-gw.json')
      writeFileSync(cfgPath, JSON.stringify({ apiKey: 'sk-doubao-existing' }), 'utf8')
      process.env.DOUBAO_GW_CONFIG = cfgPath

      await persistGatewayConfig(gw.url, dataDir)
      const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
      expect(written.apiKey).toBe('sk-doubao-existing')
      expect(gw.state.mintCalls).toBe(0)
      expect(gw.state.modelsCalls).toBe(1)
    } finally {
      await gw.close()
    }
  })

  it('provisions a key for a fresh config that has none', async () => {
    const gw = await startFakeGateway([])
    try {
      const dataDir = join(sandbox, 'gw-data')
      writeAdmin(dataDir, 'adm_test')
      const cfgPath = join(sandbox, 'doubao-gw.json')
      process.env.DOUBAO_GW_CONFIG = cfgPath

      await persistGatewayConfig(gw.url, dataDir)
      const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
      expect(written.apiKey).toBe('sk-doubao-1')
      expect(gw.state.mintCalls).toBe(1)
    } finally {
      await gw.close()
    }
  })

  it('drops a stored admin token when the admin API rejects it', async () => {
    const gw = await startFakeGateway([])
    try {
      const dataDir = join(sandbox, 'gw-data')
      writeAdmin(dataDir, 'adm_wrong')
      const cfgPath = join(sandbox, 'doubao-gw.json')
      writeFileSync(cfgPath, JSON.stringify({ apiKey: 'adm_wrong' }), 'utf8')
      process.env.DOUBAO_GW_CONFIG = cfgPath

      await persistGatewayConfig(gw.url, dataDir)
      const written = JSON.parse(readFileSync(cfgPath, 'utf8')) as Record<string, unknown>
      expect('apiKey' in written).toBe(false)
      expect(gw.state.mintCalls).toBe(1)
    } finally {
      await gw.close()
    }
  })
})
