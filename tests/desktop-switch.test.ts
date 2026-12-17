/**
 * The settings-panel switch for the desktop bridge.
 *
 * The thing worth pinning is that the panel and the `--relay desktop` CLI share
 * ONE file: a switch that wrote its own copy would show "on" while requests
 * still went direct, which is exactly the class of bug this route exists to
 * avoid. The env-override refusal is the second: the environment wins at
 * request time, so a 200 there would be a lie.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DOUBAO_DESKTOP_PATH,
  registerDoubaoDesktopRoute,
  type DoubaoDesktopView,
  type WebServerLike,
} from '../src/doubao-status.ts'
import {
  desktopBridgeEnabled,
  desktopBridgeEnvOverride,
  setDesktopBridgeEnabled,
} from '../src/doubao-desktop.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

const routes = new Map<string, Handler>()
const webServer: WebServerLike = {
  register(route) {
    routes.set(route.path, route.handler as Handler)
    return () => { routes.delete(route.path) }
  },
}

let home: string
let savedHome: string | undefined
let savedProfile: string | undefined
let savedBridge: string | undefined
let server: Server
let base: string
let changed: boolean[]

function view(): DoubaoDesktopView {
  return {
    ok: true,
    enabled: desktopBridgeEnabled(),
    available: true,
    appPath: 'C:/Doubao/Doubao.exe',
    envOverride: desktopBridgeEnvOverride(),
  }
}

beforeEach(async () => {
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  savedBridge = process.env.DSH_DOUBAO_DESKTOP_BRIDGE
  home = mkdtempSync(join(tmpdir(), 'doubao-desktop-switch-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.DSH_DOUBAO_DESKTOP_BRIDGE
  changed = []
  routes.clear()
  registerDoubaoDesktopRoute({ webServer }, {
    status: view,
    setEnabled: (enabled) => { setDesktopBridgeEnabled(enabled) },
    onChanged: (enabled) => { changed.push(enabled) },
  })
  server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    const handler = routes.get(path)
    if (handler === undefined) {
      res.writeHead(404).end()
      return
    }
    void handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  base = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(home, { recursive: true, force: true })
  for (const [name, value] of [
    ['HOME', savedHome], ['USERPROFILE', savedProfile],
    ['DSH_DOUBAO_DESKTOP_BRIDGE', savedBridge],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  routes.clear()
})

function toggle(enabled: unknown): Promise<Response> {
  return fetch(`${base}${DOUBAO_DESKTOP_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-doubao-write': '1' },
    body: JSON.stringify({ enabled }),
  })
}

describe('desktop bridge switch route', () => {
  it('reports the current state and whether an app was found', async () => {
    const response = await fetch(`${base}${DOUBAO_DESKTOP_PATH}`)
    expect(response.status).toBe(200)
    const body = await response.json() as DoubaoDesktopView
    expect(body).toMatchObject({ ok: true, enabled: false, available: true, envOverride: null })
    expect(body.appPath).toBe('C:/Doubao/Doubao.exe')
  })

  it('writes the SAME file the CLI reads', async () => {
    const response = await toggle(true)
    expect(response.status).toBe(200)
    expect((await response.json() as DoubaoDesktopView).enabled).toBe(true)
    // The panel and the CLI must agree, so assert the file the CLI writes and
    // the in-process reader the request path uses, not just the HTTP reply.
    expect(desktopBridgeEnabled()).toBe(true)
    const onDisk = JSON.parse(
      readFileSync(join(home, '.dsh', 'doubao-desktop-bridge.json'), 'utf8'),
    ) as { enabled?: boolean }
    expect(onDisk.enabled).toBe(true)
    expect(changed).toEqual([true])

    const off = await toggle(false)
    expect(off.status).toBe(200)
    expect(desktopBridgeEnabled()).toBe(false)
    expect(changed).toEqual([true, false])
  })

  it('rejects a write without the non-simple header', async () => {
    const response = await fetch(`${base}${DOUBAO_DESKTOP_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    })
    expect(response.status).toBe(403)
    expect(desktopBridgeEnabled()).toBe(false)
  })

  it('rejects a non-boolean payload', async () => {
    const response = await toggle('yes')
    expect(response.status).toBe(400)
    expect(desktopBridgeEnabled()).toBe(false)
  })

  it('refuses instead of writing a value the environment would ignore', async () => {
    const configPath = join(home, '.dsh', 'doubao-desktop-bridge.json')
    process.env.DSH_DOUBAO_DESKTOP_BRIDGE = '0'
    const blocked = await toggle(true)
    expect(blocked.status).toBe(409)
    expect(String((await blocked.json() as { error?: string }).error)).toContain('DSH_DOUBAO_DESKTOP_BRIDGE=0')
    // Assert the FILE, not the env-derived reader: `desktopBridgeEnabled()`
    // returns the override regardless of what was written, so it cannot prove
    // nothing landed. A route that called `setEnabled` before returning 409
    // would still pass that check.
    expect(existsSync(configPath)).toBe(false)
    expect(desktopBridgeEnabled()).toBe(false)
    expect(changed).toEqual([])

    // Pre-seed a known value: the second refusal must leave the file byte-for-byte
    // as it was, which also catches a write-then-rollback.
    setDesktopBridgeEnabled(true)
    const before = readFileSync(configPath, 'utf8')
    process.env.DSH_DOUBAO_DESKTOP_BRIDGE = '1'
    const alsoBlocked = await toggle(false)
    expect(alsoBlocked.status).toBe(409)
    expect(readFileSync(configPath, 'utf8')).toBe(before)
    expect(desktopBridgeEnabled()).toBe(true)
    expect(changed).toEqual([])
  })

  it('refuses a method other than GET or POST', async () => {
    const response = await fetch(`${base}${DOUBAO_DESKTOP_PATH}`, { method: 'DELETE' })
    expect(response.status).toBe(405)
  })
})
