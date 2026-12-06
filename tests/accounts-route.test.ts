/**
 * The account route's browser-facing contract.
 *
 * The storage tests cover the registry; this file covers the HTTP fence and the
 * payload shape the card actually receives. A route that leaks a sealed blob or
 * accepts a write without the marker would pass every storage test and still be
 * a security regression.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  invalidateAccountCredentialCache,
  registerLoggedInAccount,
  resetAccountsCache,
} from '../src/doubao-accounts.ts'
import {
  DOUBAO_ACCOUNTS_PATH,
  DOUBAO_ACTIVITY_PATH,
  registerDoubaoAccountsRoute,
  registerDoubaoActivityRoute,
  type WebServerLike,
} from '../src/doubao-status.ts'
import { resetActivityCache } from '../src/doubao-activity.ts'

type Handler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

const SESSION = new Map<string, string>([
  ['sessionid', 'route-session'],
  ['sessionid_ss', 'route-session-ss'],
  ['sid_tt', 'route-sid'],
  ['uid_tt', 'route-uid'],
  ['sid_guard', 'r|1700000000|2592000|"x"'],
])

let home: string
let savedHome: string | undefined
let savedProfile: string | undefined
let server: Server
let base: string
const routes = new Map<string, Handler>()

const webServer: WebServerLike = {
  register(route) {
    routes.set(route.path, route.handler as Handler)
    return () => { routes.delete(route.path) }
  },
}

beforeEach(async () => {
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  home = mkdtempSync(join(tmpdir(), 'dsh-doubao-route-'))
  process.env.HOME = home
  delete process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  resetAccountsCache()
  resetActivityCache()
  invalidateAccountCredentialCache()
  routes.clear()
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ data: { name: 'Route User', user_id_str: 'route-uid' } }),
  }) as Response))
  await registerLoggedInAccount(SESSION)
  // The identity stub must not swallow the route's own localhost requests.
  vi.unstubAllGlobals()
  registerDoubaoAccountsRoute({ webServer })
  registerDoubaoActivityRoute({ webServer })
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
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  if (savedProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedProfile
  resetAccountsCache()
  resetActivityCache()
})

describe('accounts route', () => {
  it('lists accounts without exposing a cookie or a sealed blob', async () => {
    const response = await fetch(`${base}${DOUBAO_ACCOUNTS_PATH}`)
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).not.toContain('route-session')
    expect(text).not.toContain('sealed')
    const body = JSON.parse(text) as { accounts: Array<{ label: string; active: boolean }> }
    expect(body.accounts).toHaveLength(1)
    expect(body.accounts[0]?.label).toBe('Route User')
    expect(body.accounts[0]?.active).toBe(true)
  })

  it('rejects a write without the non-simple header', async () => {
    const response = await fetch(`${base}${DOUBAO_ACCOUNTS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'pool', ids: [], autoSwitch: true }),
    })
    expect(response.status).toBe(403)
  })

  it('accepts a marked pool update and exports a portable backup', async () => {
    const current = JSON.parse(await (await fetch(`${base}${DOUBAO_ACCOUNTS_PATH}`)).text()) as {
      accounts: Array<{ id: string }>
    }
    const id = current.accounts[0]?.id ?? ''
    const pooled = await fetch(`${base}${DOUBAO_ACCOUNTS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-doubao-write': '1' },
      body: JSON.stringify({ action: 'pool', ids: [id], autoSwitch: true }),
    })
    expect(pooled.status).toBe(200)
    expect((await pooled.json() as { autoSwitch: boolean }).autoSwitch).toBe(true)

    const exported = await fetch(`${base}${DOUBAO_ACCOUNTS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-doubao-write': '1' },
      body: JSON.stringify({ action: 'export' }),
    })
    expect(exported.status).toBe(200)
    const body = await exported.json() as { backup: { accounts: Array<{ header: string }> } }
    expect(body.backup.accounts[0]?.header).toContain('sessionid=route-session')
  })
})

describe('activity route', () => {
  it('lists and clears', async () => {
    const listed = await fetch(`${base}${DOUBAO_ACTIVITY_PATH}`)
    expect(listed.status).toBe(200)
    expect(Array.isArray((await listed.json() as { entries: unknown[] }).entries)).toBe(true)

    const cleared = await fetch(`${base}${DOUBAO_ACTIVITY_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-doubao-write': '1' },
      body: JSON.stringify({ action: 'clear' }),
    })
    expect(cleared.status).toBe(200)
    expect((await cleared.json() as { entries: unknown[] }).entries).toEqual([])
  })
})
