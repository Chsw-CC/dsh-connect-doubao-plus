/**
 * Tests for the settings save route.
 *
 * This route is the whole persistence story for the card (the host settings
 * path is closed to this plugin), so the security guards and the read-back
 * contract are pinned here rather than left to a manual probe.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOUBAO_AUTH_PATH, DOUBAO_IMAGEGEN_PATH, DOUBAO_SAVE_PATH, registerDoubaoAuthRoute, registerDoubaoImagegenRoute, registerDoubaoSaveRoute, type WebServerLike } from '../src/doubao-status.ts'
import { createDoubaoShim } from '../src/doubao-shim.ts'
import { readStoredSettings, withStoredSettings, writeStoredImagegenSettings, writeStoredSetting } from '../src/doubao-store.ts'

interface Captured {
  status: number
  body: Record<string, unknown>
}

/** Build a fake webServer that captures the handler for direct invocation. */
function harness(deps: Parameters<typeof registerDoubaoSaveRoute>[1]) {
  return captureRoute(ctx => registerDoubaoSaveRoute(ctx, deps))
}

function captureRoute(register: (ctx: { webServer: WebServerLike }) => () => void) {
  let handler: ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>) | undefined
  let path: string | undefined
  const ctx = {
    webServer: {
      register(route: { path: string; handler: typeof handler }): () => void {
        path = route.path
        handler = route.handler
        return () => { handler = undefined }
      },
    },
  }
  register(ctx)
  const call = async (
    method: string,
    body?: unknown,
    headers: Record<string, string> = {},
    options: { writeHeader?: boolean; remoteAddress?: string } = {},
  ): Promise<Captured> => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
    // A real browser always sends Host, and the guard now requires it to be
    // loopback. The marker is what a same-origin write carries.
    const base: Record<string, string> = { host: '127.0.0.1:63052', 'content-type': 'application/json' }
    if (method === 'POST' && options.writeHeader !== false) base['x-dsh-doubao-write'] = '1'
    const req = {
      method,
      headers: { ...base, ...headers },
      socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
    } as unknown as IncomingMessage
    const captured: Captured = { status: 0, body: {} }
    const res = {
      writeHead(status: number) { captured.status = status; return res },
      end(payload: string) { captured.body = JSON.parse(payload) as Record<string, unknown> },
    } as unknown as ServerResponse
    await handler?.(req, res)
    return captured
  }
  return { call, pathOf: () => path }
}

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-route-'))
  file = join(dir, 'settings.json')
  vi.stubEnv('DSH_DOUBAO_IMAGEGEN_PORT', undefined)
  vi.stubEnv('DSH_DOUBAO_IMAGEGEN_TOKEN', undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('registerDoubaoSaveRoute', () => {
  it('registers on the documented path', () => {
    const h = harness({ write: () => {}, read: () => ({}) })
    expect(h.pathOf()).toBe(DOUBAO_SAVE_PATH)
  })

  it('returns the stored settings on GET', async () => {
    writeStoredSetting('toolEmulation', true, file)
    const h = harness({ write: () => {}, read: () => readStoredSettings(file) })
    const res = await h.call('GET')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, value: { toolEmulation: true } })
  })

  it('keeps the image key out of general settings readbacks', async () => {
    writeStoredImagegenSettings({ token: 'local-test-key', port: 37907 }, file)
    const h = harness({ write: (field, value) => writeStoredSetting(field, value, file), read: () => readStoredSettings(file) })
    expect((await h.call('GET')).body.value).toEqual({ imagegenPort: 37907 })
    const saved = await h.call('POST', { field: 'toolEmulation', value: false })
    expect(saved.body.value).toEqual({ imagegenPort: 37907, toolEmulation: false })
  })

  it('writes on POST and echoes the new file state', async () => {
    const h = harness({
      write: (field, value) => { writeStoredSetting(field, value, file) },
      read: () => readStoredSettings(file),
    })
    const res = await h.call('POST', { field: 'toolEmulation', value: true })
    expect(res.status).toBe(200)
    expect(res.body.value).toEqual({ toolEmulation: true })
    expect(readStoredSettings(file)).toEqual({ toolEmulation: true })
  })

  it('calls onApplied so the live provider config follows the file', async () => {
    const seen: Array<[string, unknown]> = []
    const h = harness({
      write: (field, value) => { writeStoredSetting(field, value, file) },
      read: () => readStoredSettings(file),
      onApplied: (field, value) => { seen.push([field, value]) },
    })
    await h.call('POST', { field: 'enabledModelIds', value: ['0', '3'] })
    expect(seen).toEqual([['enabledModelIds', ['0', '3']]])
  })

  it('includes diagnostics when the caller supplies them', async () => {
    const h = harness({
      write: (field, value) => { writeStoredSetting(field, value, file) },
      read: () => readStoredSettings(file),
      diagnostics: () => ({ configureRan: true }),
    })
    const res = await h.call('POST', { field: 'toolEmulation', value: false })
    expect(res.body.diagnostics).toEqual({ configureRan: true })
  })

  it('rejects methods other than GET and POST', async () => {
    const h = harness({ write: () => {}, read: () => ({}) })
    expect((await h.call('DELETE')).status).toBe(405)
    expect((await h.call('PUT')).status).toBe(405)
  })

  it('rejects a non-loopback Origin', async () => {
    const h = harness({ write: () => {}, read: () => ({}) })
    const res = await h.call('POST', { field: 'toolEmulation', value: true }, { origin: 'https://evil.example' })
    expect(res.status).toBe(403)
  })

  it('accepts a loopback Origin', async () => {
    const h = harness({ write: () => {}, read: () => ({}) })
    const res = await h.call('POST', { field: 'toolEmulation', value: true }, { origin: 'http://127.0.0.1:1234' })
    expect(res.status).toBe(200)
  })

  it('rejects a write that does not carry the marker header', async () => {
    let written = false
    const h = harness({ read: () => ({}), write: () => { written = true } })
    const result = await h.call('POST', { field: 'toolEmulation', value: true }, {}, { writeHeader: false })
    expect(result.status).toBe(403)
    expect(result.body.error).toBe('missing-write-header')
    expect(written).toBe(false)
  })

  it('rejects a request whose Host is not loopback', async () => {
    // DNS rebinding: the page's own hostname resolves to 127.0.0.1, but the
    // Host header still carries the attacker's name.
    let written = false
    const h = harness({ read: () => ({}), write: () => { written = true } })
    const result = await h.call('POST', { field: 'toolEmulation', value: true }, { host: 'evil.example' })
    expect(result.status).toBe(403)
    expect(result.body.error).toBe('host-not-loopback')
    expect(written).toBe(false)
  })

  it('rejects a request the browser labels cross-site', async () => {
    const h = harness({ read: () => ({}), write: () => {} })
    const result = await h.call('GET', undefined, { 'sec-fetch-site': 'cross-site' })
    expect(result.status).toBe(403)
  })

  it('still accepts a plain same-origin read', async () => {
    // A same-origin fetch sends no Origin at all; that must keep working.
    const h = harness({ read: () => ({ toolEmulation: true }), write: () => {} })
    const result = await h.call('GET')
    expect(result.status).toBe(200)
  })

  it('rejects a field outside the allow-list and does not write', async () => {
    let written = false
    const h = harness({ write: () => { written = true }, read: () => ({}) })
    const res = await h.call('POST', { field: 'authFile', value: 'C:/secret' })
    expect(res.status).toBe(400)
    expect(written).toBe(false)
  })

  it('rejects a wrong value shape before touching the file', async () => {
    let written = false
    const h = harness({ write: () => { written = true }, read: () => ({}) })
    const enabled = await h.call('POST', { field: 'enabledModelIds', value: '0' })
    const tools = await h.call('POST', { field: 'toolEmulation', value: 'true' })
    expect(enabled.status).toBe(400)
    expect(tools.status).toBe(400)
    expect(written).toBe(false)
  })

  it('rejects the profile directory now that the picker is gone', async () => {
    // The card used to choose a client profile here. With the client-cookie path
    // removed the field has no writer, so accepting it would only store a value
    // nothing reads until the next restart.
    let written = false
    const h = harness({ write: () => { written = true }, read: () => ({}) })
    const res = await h.call('POST', { field: 'profileDir', value: 'D:/Doubao/User Data' })
    expect(res.status).toBe(400)
    expect(written).toBe(false)
  })

  it('reports a write failure as 500 with the error name', async () => {
    const h = harness({
      write: () => { throw new TypeError('disk on fire') },
      read: () => ({}),
    })
    const res = await h.call('POST', { field: 'toolEmulation', value: true })
    expect(res.status).toBe(500)
    expect(res.body.errorName).toBe('TypeError')
    expect(String(res.body.error)).toContain('disk on fire')
  })
})

describe('registerDoubaoImagegenRoute', () => {
  it('enables the live endpoint once, copies its key on request and disables it', async () => {
    let current = withStoredSettings({ imagegenToken: '' }, file)
    const shim = createDoubaoShim({ imagegenToken: () => current.imagegenToken || undefined })
    const origin = await shim.baseUrl()
    const h = captureRoute(ctx => registerDoubaoImagegenRoute(ctx, {
      status: () => ({
        enabled: shim.imagesEnabled(),
        origin: shim.baseUrlSync(),
        port: current.imagegenPort,
        restartRequired: current.imagegenPort !== 0,
      }),
      settings: {
        readKey: () => readStoredSettings(file).imagegenToken || undefined,
        write: (patch) => {
          writeStoredImagegenSettings(patch, file)
          current = withStoredSettings({ imagegenToken: '' }, file)
        },
      },
    }))
    const imageRequest = (key: string) => fetch(origin + '/v1/images/generations', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'text/plain' },
    })
    try {
      expect(h.pathOf()).toBe(DOUBAO_IMAGEGEN_PATH)
      expect((await h.call('GET')).body).toMatchObject({ enabled: false, keyAvailable: false })
      expect((await h.call('POST', { action: 'enable' }, {}, { writeHeader: false })).status).toBe(403)
      expect((await h.call('POST', { action: 'enable' }, { origin: 'http://127.0.0.1:1234' })).status).toBe(403)
      expect(readStoredSettings(file)).toEqual({})

      const enabled = await h.call('POST', { action: 'enable' }, { origin: 'http://127.0.0.1:63052' })
      expect(enabled.body).toMatchObject({ enabled: true, baseUrl: origin + '/v1', model: 'image-gen', keyAvailable: true })
      expect(enabled.body).not.toHaveProperty('key')
      expect((await h.call('GET')).body).not.toHaveProperty('key')
      const forbidden = await h.call('POST', { action: 'copy-key' }, { 'sec-fetch-site': 'same-site' })
      expect(forbidden.status).toBe(403)
      expect(forbidden.body).not.toHaveProperty('key')
      const remote = await h.call('POST', { action: 'copy-key' }, {}, { remoteAddress: '192.0.2.1' })
      expect(remote.status).toBe(403)
      expect(remote.body).not.toHaveProperty('key')
      const { key } = (await h.call('POST', { action: 'copy-key' }, {
        'sec-fetch-site': 'same-origin',
        origin: 'http://127.0.0.1:63052',
      })).body as { key: string }
      expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/)
      await h.call('POST', { action: 'enable' })
      expect(readStoredSettings(file).imagegenToken).toBe(key)
      expect((await imageRequest(key)).status).toBe(415)

      const invalid = await h.call('POST', { action: 'configure', port: 37907, token: 'invalid key' })
      expect(invalid.status).toBe(400)
      expect(readStoredSettings(file)).toEqual({ imagegenToken: key })
      const saved = await h.call('POST', { action: 'configure', port: 37907, token: 'new-local-key' })
      expect(saved.body).toMatchObject({ baseUrl: origin + '/v1', port: 37907, restartRequired: true })
      expect(readStoredSettings(file)).toEqual({ imagegenToken: 'new-local-key', imagegenPort: 37907 })
      expect((await imageRequest(key)).status).toBe(401)

      expect((await h.call('POST', { action: 'disable' })).body).toMatchObject({ enabled: false, keyAvailable: false })
      expect((await imageRequest('new-local-key')).status).toBe(404)
      expect((await h.call('POST', { action: 'copy-key' })).status).toBe(409)
      await h.call('POST', { action: 'enable' })
      expect(readStoredSettings(file).imagegenToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect((await imageRequest('new-local-key')).status).toBe(401)
    } finally {
      await shim.close()
    }
  })
})

describe('registerDoubaoAuthRoute', () => {
  /** Capture the auth handler; POST is only exercised for its rejected shapes. */
  function harness() {
    let handler: ((req: IncomingMessage, res: ServerResponse) => void | Promise<void>) | undefined
    let path: string | undefined
    const ctx = {
      webServer: {
        register(route: { path: string; handler: typeof handler }): () => void {
          path = route.path
          handler = route.handler
          return () => { handler = undefined }
        },
      },
    }
    registerDoubaoAuthRoute(ctx as never)
    const call = async (method: string, body?: unknown, writeHeader = true): Promise<Captured> => {
      const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
      const headers: Record<string, string> = { host: '127.0.0.1:63052', 'content-type': 'application/json' }
      if (method === 'POST' && writeHeader) headers['x-dsh-doubao-write'] = '1'
      const req = {
        method,
        headers,
        async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
      } as unknown as IncomingMessage
      const captured: Captured = { status: 0, body: {} }
      const res = {
        writeHead(status: number) { captured.status = status; return res },
        end(payload: string) { captured.body = JSON.parse(payload) as Record<string, unknown> },
      } as unknown as ServerResponse
      await handler?.(req, res)
      return captured
    }
    return { call, pathOf: () => path }
  }

  it('registers on the documented path', () => {
    expect(harness().pathOf()).toBe(DOUBAO_AUTH_PATH)
  })

  it('rejects a POST body that is not the login action', async () => {
    // A typo must not open a sign-in window; only the one documented body runs it.
    const missing = await harness().call('POST', {})
    const wrong = await harness().call('POST', { action: 'switch', mode: 'client' })
    expect(missing.status).toBe(400)
    expect(wrong.status).toBe(400)
  })

  it('requires the write marker on POST, like every other write route', async () => {
    expect((await harness().call('POST', { action: 'login' }, false)).status).toBe(403)
  })

  it('rejects methods other than GET and POST', async () => {
    expect((await harness().call('DELETE')).status).toBe(405)
  })
})
