/**
 * Unit tests for the native ACP transport (doubao-acp.ts / doubao-acp-chat.ts /
 * doubao-transport.ts). Pure-function coverage plus a fake CLI subprocess and a
 * mocked session manager — no real Doubao account or CLI login is contacted.
 */
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  AcpClient,
  AcpError,
  acpModelId,
  translateAcpError,
} from '../src/doubao-acp.ts'
import {
  AcpChatSession,
  buildFullPrompt,
  effortFromOptions,
  effortToAcp,
  lastUserText,
  workDirOf,
} from '../src/doubao-acp-chat.ts'
import {
  __resetTransportCacheForTests,
  acpChatEnabled,
  gatewayHttpEnabled,
  managedEgress,
  transportMode,
} from '../src/doubao-transport.ts'

describe('acpModelId', () => {
  it('strips the person- prefix and slugifies', () => {
    expect(acpModelId('person-glm-5-4')).toBe('acp-glm-5-4')
    expect(acpModelId('person-deepseek-v4.1-flash')).toBe('acp-deepseek-v4-1-flash')
    expect(acpModelId('person-kimi-k3-1-pro-highspeed')).toBe('acp-kimi-k3-1-pro-highspeed')
  })
  it('strips trailing date suffixes', () => {
    expect(acpModelId('person-deepseek-v4-1-flash-261017')).toBe('acp-deepseek-v4-1-flash')
    expect(acpModelId('person-kimi-k3-2-flash-261017')).toBe('acp-kimi-k3-2-flash')
  })
  it('passes through numeric keys', () => {
    expect(acpModelId('9')).toBe('acp-9')
    expect(acpModelId('seed-lite-7b')).toBe('acp-seed-lite-7b')
  })
})

describe('translateAcpError', () => {
  it('maps authentication failures to acp_login_required / 401', () => {
    const e = translateAcpError({ code: -32000, message: 'Authentication required' })
    expect(e.code).toBe('acp_login_required')
    expect(e.status).toBe(401)
  })
  it('maps -32602 to acp_invalid_params / 400', () => {
    const e = translateAcpError({ code: -32602, message: 'Unknown model' })
    expect(e.code).toBe('acp_invalid_params')
    expect(e.status).toBe(400)
  })
  it('maps a broken shared runtime to acp_runtime_gone', () => {
    const e = translateAcpError({ code: -32000, message: 'auth_unavailable: 运行时与共享服务断开连接' })
    expect(e.code).toBe('acp_runtime_gone')
  })
  it('falls back to acp_error', () => {
    const e = translateAcpError({ code: -1, message: 'boom' })
    expect(e.code).toBe('acp_error')
    expect(e.status).toBe(502)
  })
})

describe('effort mapping', () => {
  it('maps numeric Doubao levels onto ACP effort values', () => {
    expect(effortToAcp(3)).toBe('low')
    expect(effortToAcp(4)).toBe('medium')
    expect(effortToAcp(5)).toBe('high')
    expect(effortToAcp(6)).toBe('xhigh')
    expect(effortToAcp(7)).toBe('max')
    expect(effortToAcp(8)).toBe('auto')
    expect(effortToAcp(undefined)).toBeUndefined()
  })
  it('maps the shim string levels onto ACP effort values', () => {
    expect(effortFromOptions('low')).toBe('low')
    // CodeRabbit: the shim maps a user-chosen `medium` to `mid`; both must render
    // the middle rung `medium`, matching effortToAcp(4).
    expect(effortFromOptions('mid')).toBe('medium')
    expect(effortFromOptions('medium')).toBe('medium')
    expect(effortFromOptions('high')).toBe('high')
    expect(effortFromOptions('xhigh')).toBe('xhigh')
    expect(effortFromOptions('max')).toBe('max')
    expect(effortFromOptions('auto')).toBe('auto')
    expect(effortFromOptions(undefined)).toBeUndefined()
    expect(effortFromOptions(5)).toBe('high')
  })
})

describe('buildFullPrompt', () => {
  it('passes a single user message through verbatim', () => {
    expect(buildFullPrompt([{ role: 'user', content: '你好' }])).toBe('你好')
  })
  it('renders multi-turn history with role labels', () => {
    const out = buildFullPrompt([
      { role: 'system', content: '只用法语' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: 'Bonjour' },
    ])
    expect(out).toContain('[system]\n只用法语')
    expect(out).toContain('你好')
    expect(out).toContain('[assistant]\nBonjour')
  })
  it('prefers the explicit header text', () => {
    expect(buildFullPrompt([{ role: 'user', content: 'ignored' }], 'explicit')).toBe('explicit')
  })
  it('returns empty for no messages', () => {
    expect(buildFullPrompt([])).toBe('')
  })
})

describe('lastUserText', () => {
  it('takes the last user message', () => {
    expect(lastUserText([
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'mid' },
      { role: 'user', content: 'second' },
    ])).toBe('second')
  })
  it('joins multi-part content', () => {
    expect(lastUserText([{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }])).toBe('a\nb')
  })
})

describe('workDirOf', () => {
  it('returns the first absolute candidate', () => {
    const a = mkdtempSync(join(tmpdir(), 'acp-wd-'))
    try {
      expect(workDirOf([undefined, a], '/fallback')).toBe(a)
    } finally {
      rmSync(a, { recursive: true, force: true })
    }
  })
  it('falls back when no candidate is absolute', () => {
    expect(workDirOf([undefined, ''], '/fallback')).toBe('/fallback')
  })
})

describe('transport selector', () => {
  const env = { ...process.env }
  beforeEach(() => {
    delete process.env.DSH_DOUBAO_UPSTREAM
    delete process.env.DSH_DOUBAO_TRANSPORT
    delete process.env.DSH_DOUBAO_GATEWAY
    __resetTransportCacheForTests()
  })
  afterEach(() => {
    process.env = { ...env }
    __resetTransportCacheForTests()
  })
  it('honours DSH_DOUBAO_UPSTREAM=acp', () => {
    process.env.DSH_DOUBAO_UPSTREAM = 'acp'
    __resetTransportCacheForTests()
    expect(transportMode()).toBe('acp')
    expect(acpChatEnabled()).toBe(true)
    expect(managedEgress()).toBe(true)
  })
  it('DSH_DOUBAO_GATEWAY=0 forces direct', () => {
    process.env.DSH_DOUBAO_GATEWAY = '0'
    __resetTransportCacheForTests()
    expect(transportMode()).toBe('direct')
    expect(managedEgress()).toBe(false)
  })
  it('explicit gateway mode', () => {
    process.env.DSH_DOUBAO_UPSTREAM = 'gateway'
    __resetTransportCacheForTests()
    expect(transportMode()).toBe('gateway')
    expect(managedEgress()).toBe(true)
    expect(acpChatEnabled()).toBe(false)
  })
  it('defaults to ACP-only when no escape-hatch env is set', () => {
    // beforeEach cleared DSH_DOUBAO_UPSTREAM / TRANSPORT / GATEWAY, so this is
    // the no-env case: chat must ride ACP regardless of whether the CLI happens
    // to be installed (a missing CLI surfaces an install error, not a silent
    // fallback to the cookie-bearing gateway/direct egress).
    expect(transportMode()).toBe('acp')
    expect(acpChatEnabled()).toBe(true)
    expect(managedEgress()).toBe(true)
    expect(gatewayHttpEnabled()).toBe(false)
  })
})

describe('AcpChatSession with a fake client', () => {
  function fakeClient(overrides: Partial<AcpClient> = {}): AcpClient {
    const client = Object.create(AcpClient.prototype) as AcpClient
    const store: Record<string, string> = {}
    Object.assign(client, {
      ensureStarted: async () => client,
      getSession: (k: string) => store[k],
      setSession: (k: string, v: string) => { store[k] = v },
      dropSession: (k: string) => { delete store[k] },
      newSession: async () => ({ sessionId: `sess-${Math.random().toString(36).slice(2)}` }),
      loadSession: async (sid: string) => ({ sessionId: sid }),
      setConfigOption: async () => ({}),
      ...overrides,
    })
    return client
  }

  it('creates a session and applies model + effort options', async () => {
    const applied: Array<[string, string]> = []
    const client = fakeClient({
      setConfigOption: (async (sid: string, id: string, value: string) => { applied.push([id, value]); return {} }) as AcpClient['setConfigOption'],
    })
    const session = new AcpChatSession(client)
    const sid = await session.prepare('/tmp', 'wk-1', 'conv-1', 'high')
    expect(typeof sid).toBe('string')
    expect(applied).toContainEqual(['model', 'wk-1'])
    expect(applied).toContainEqual(['effort', 'high'])
  })

  it('reuses an existing session via load', async () => {
    let loaded = ''
    const client = fakeClient({
      getSession: () => 'existing-sess',
      loadSession: (async (sid: string) => { loaded = sid; return { sessionId: sid } }) as AcpClient['loadSession'],
    })
    const session = new AcpChatSession(client)
    const sid = await session.prepare('/tmp', 'wk-1', 'conv-1', undefined)
    expect(sid).toBe('existing-sess')
    expect(loaded).toBe('existing-sess')
  })

  it('serialises concurrent turns on the same key', async () => {
    const client = fakeClient()
    const session = new AcpChatSession(client)
    const order: number[] = []
    const run = (n: number, ms: number) => session.withLock('/tmp', 'wk-1', 'conv-1', async () => {
      order.push(n)
      await new Promise((r) => setTimeout(r, ms))
      order.push(n + 100)
    })
    await Promise.all([run(1, 30), run(2, 5)])
    // The first turn must fully finish before the second starts.
    expect(order).toEqual([1, 101, 2, 102])
  })

  it('keys sessions by conversation identity, not just cwd+model', async () => {
    // Two conversations sharing cwd+model must get different session keys, so
    // neither resumes the other's CLI history (CodeRabbit finding).
    const keys: string[] = []
    const client = fakeClient({
      newSession: (async () => ({ sessionId: 's' })) as AcpClient['newSession'],
      setSession: ((k: string, v: string) => { keys.push(k) }) as AcpClient['setSession'],
    })
    const session = new AcpChatSession(client)
    await session.prepare('/tmp', 'wk-1', 'conv-A', undefined)
    await session.prepare('/tmp', 'wk-1', 'conv-B', undefined)
    expect(new Set(keys).size).toBe(2)
    expect(keys[0]).not.toBe(keys[1])
  })

  it('a rejected model surfaces as an error, not a silent fallback', async () => {
    const client = fakeClient({
      setConfigOption: (async () => { throw new AcpError('Unknown model', 'acp_invalid_params', 400) }) as AcpClient['setConfigOption'],
    })
    const session = new AcpChatSession(client)
    await expect(session.prepare('/tmp', 'nope', 'conv-1', undefined)).rejects.toThrow(AcpError)
  })
})

describe('AcpClient path sandbox', () => {
  it('confines reads/writes to the workspace root (component boundary)', () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-sandbox-'))
    try {
      const client = new AcpClient({ exe: 'nonexistent', workspaceRoot: root })
      // Access the private sandbox via a read attempt through serveRequest is
      // internal; exercise the boundary through the public read path by calling
      // the prototype method with a crafted `this`.
      const sandbox = (AcpClient.prototype as unknown as {
        sandboxPath(this: AcpClient, raw: string): string
      }).sandboxPath
      const inside = sandbox.call(client, join(root, 'sub', 'file.txt'))
      expect(inside.startsWith(root)).toBe(true)
      // A sibling directory sharing a string prefix must be rejected.
      expect(() => sandbox.call(client, `${root}-evil/file.txt`)).toThrow(/outside the workspace root/)
      // Directory traversal must be rejected.
      expect(() => sandbox.call(client, join(root, '..', '..', 'Windows'))).toThrow(/outside the workspace root/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a symlink that points outside the workspace root (CWE-61)', () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-symroot-'))
    const outside = mkdtempSync(join(tmpdir(), 'acp-symout-'))
    try {
      const client = new AcpClient({ exe: 'nonexistent', workspaceRoot: root })
      const sandbox = (AcpClient.prototype as unknown as {
        sandboxPath(this: AcpClient, raw: string): string
      }).sandboxPath
      const link = join(root, 'link')
      try {
        symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
      } catch {
        // Symlink creation can be unavailable (Windows without developer mode);
        // skip rather than fail the suite on a platform limitation.
        return
      }
      // A file reached THROUGH the external symlink must be rejected even though
      // its lexical path is inside the root.
      expect(() => sandbox.call(client, join(link, 'existing.txt'))).toThrow(/outside the workspace root/)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
