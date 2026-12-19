/**
 * The account pool's 「扫码登录新账号」 QR entry.
 *
 * The ordinary 「重新登录」 reuses the login browser's current session: that is
 * right for renewing the active account, but it cannot add a second account —
 * the browser would hand back the same cookie it already has. `add-account`
 * asks browserLogin to start from a clean login page (fresh: true), registers
 * the scanned account into the pool, and leaves the active account alone.
 */
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const loginMock = vi.hoisted(() => ({ impl: vi.fn() }))

vi.mock('../src/doubao-auth-browser.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-auth-browser.ts')>()
  return { ...actual, browserLogin: (...args: unknown[]) => loginMock.impl(...args) }
})

import {
  invalidateAccountCredentialCache,
  listAccounts,
  registerLoggedInAccount,
  resetAccountsCache,
} from '../src/doubao-accounts.ts'
import { resetActivityCache } from '../src/doubao-activity.ts'
import { DOUBAO_AUTH_PATH, registerDoubaoAuthRoute } from '../src/doubao-status.ts'

const SESSION_A = new Map<string, string>([
  ['sessionid', 'a-session'],
  ['sessionid_ss', 'a-session-ss'],
  ['sid_tt', 'a-sid'],
  ['uid_tt', 'a-uid'],
])
const SESSION_B = new Map<string, string>([
  ['sessionid', 'b-session'],
  ['sessionid_ss', 'b-session-ss'],
  ['sid_tt', 'b-sid'],
  ['uid_tt', 'b-uid'],
])

interface Captured { status: number; body: Record<string, unknown> }

let home: string
let savedHome: string | undefined
let savedProfile: string | undefined

function authHarness() {
  let handler: ((req: unknown, res: unknown) => void | Promise<void>) | undefined
  let path: string | undefined
  registerDoubaoAuthRoute({
    webServer: {
      register(route: { path: string; handler: typeof handler }): () => void {
        path = route.path
        handler = route.handler
        return () => { handler = undefined }
      },
    },
  } as never)
  const call = async (method: string, body?: unknown, writeHeader = true): Promise<Captured> => {
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
    const headers: Record<string, string> = { host: '127.0.0.1:63052', 'content-type': 'application/json' }
    if (method === 'POST' && writeHeader) headers['x-dsh-doubao-write'] = '1'
    const req = {
      method,
      headers,
      async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
    }
    const captured: Captured = { status: 0, body: {} }
    const res = {
      writeHead(status: number) { captured.status = status; return res },
      end(payload: string) { captured.body = JSON.parse(payload) as Record<string, unknown> },
    }
    await handler?.(req, res)
    return captured
  }
  return { call, pathOf: () => path }
}

beforeEach(async () => {
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  home = mkdtempSync(join(tmpdir(), 'dsh-doubao-add-account-'))
  process.env.HOME = home
  delete process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  resetAccountsCache()
  resetActivityCache()
  invalidateAccountCredentialCache()
  loginMock.impl.mockReset()
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const cookie = String((init?.headers as Record<string, string> | undefined)?.cookie ?? '')
    const a = cookie.includes('a-session')
    return {
      ok: true,
      json: async () => ({ data: { name: a ? 'Alice' : 'Bob', user_id_str: a ? 'uid-a' : 'uid-b' } }),
    } as Response
  }))
  await registerLoggedInAccount(SESSION_A)
})

afterEach(() => {
  vi.unstubAllGlobals()
  rmSync(home, { recursive: true, force: true })
  if (savedHome === undefined) delete process.env.HOME
  else process.env.HOME = savedHome
  if (savedProfile === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = savedProfile
  resetAccountsCache()
  resetActivityCache()
})

describe('POST /auth add-account (pool QR entry)', () => {
  it('scans with a fresh login page, joins the pool and keeps the active account', async () => {
    const before = listAccounts()
    const activeId = before.activeAccountId
    loginMock.impl.mockResolvedValue({ ok: true, pairs: SESSION_B, header: 'sessionid=b-session' })

    const response = await authHarness().call('POST', { action: 'add-account' })
    expect(response.status).toBe(200)
    const added = response.body.added as { ok: boolean; id: string; label: string; created: boolean }
    expect(added.ok).toBe(true)
    expect(added.created).toBe(true)
    expect(added.label).toBe('Bob')

    // The login browser must be cleared first, or it would hand back account A.
    expect(loginMock.impl).toHaveBeenCalledWith({ fresh: true })

    const after = listAccounts()
    expect(after.accounts).toHaveLength(2)
    expect(after.activeAccountId).toBe(activeId)
    expect(after.poolIds).toContain(added.id)
    expect(after.accounts.find((account) => account.id === added.id)?.inPool).toBe(true)
    expect(after.accounts.find((account) => account.id === added.id)?.active).toBe(false)
  })

  it('still accepts the ordinary login action without the fresh flag', async () => {
    loginMock.impl.mockResolvedValue({ ok: true, pairs: SESSION_B, header: 'sessionid=b-session' })
    const response = await authHarness().call('POST', { action: 'login' })
    expect(response.status).toBe(200)
    expect(loginMock.impl).toHaveBeenCalledWith({})
    // Normal login still makes the scanned account active.
    expect(listAccounts().activeAccountId).toBe(listAccounts().accounts[1]?.id)
  })

  it('reports a failed scan as a reason the card can show', async () => {
    loginMock.impl.mockResolvedValue({ ok: false, reason: '等待登录超时。扫码完成后请重试。' })
    const response = await authHarness().call('POST', { action: 'add-account' })
    expect(response.status).toBe(200)
    expect(response.body.signedIn).toBe(false)
    expect(String(response.body.detail)).toContain('等待登录超时')
  })

  it('still rejects unknown actions and a missing write marker', async () => {
    const h = authHarness()
    expect((await h.call('POST', { action: 'switch' })).status).toBe(400)
    expect((await h.call('POST', { action: 'add-account' }, false)).status).toBe(403)
  })
})
