/**
 * Batched credential unsealing.
 *
 * Reading a roster used to open one PowerShell child per account. On Windows
 * that cost is not the crypt32 call but the spawn itself — PowerShell starting,
 * loading `System.Security`, JIT-compiling the call site — and `spawnSync` holds
 * the event loop for all of it, so a pool of five stalled a chat turn's first
 * token for five spawns.
 *
 * The property these tests lock down is therefore not "faster" (a clock cannot
 * be asserted reliably in CI) but "still correct when many blobs share one
 * helper": every account gets its own verdict, one unreadable blob cannot cost
 * the others their answer, and the order of the answers matches the request.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sealAccountSecrets, unsealAccountSecrets } from '../src/doubao-auth.ts'
import {
  accountCandidates,
  exportAccounts,
  invalidateAccountCredentialCache,
  listAccounts,
  registerLoggedInAccount,
  resetAccountsCache,
  setAccountPool,
} from '../src/doubao-accounts.ts'
import { resetActivityCache } from '../src/doubao-activity.ts'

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

const SESSION_C = new Map<string, string>([
  ['sessionid', 'c-session'],
  ['sessionid_ss', 'c-session-ss'],
  ['sid_tt', 'c-sid'],
  ['uid_tt', 'c-uid'],
])

let home: string
let savedHome: string | undefined
let savedProfile: string | undefined

beforeEach(() => {
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  home = mkdtempSync(join(tmpdir(), 'dsh-doubao-batch-'))
  process.env.HOME = home
  delete process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  resetAccountsCache()
  resetActivityCache()
  invalidateAccountCredentialCache()
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const cookie = String((init?.headers as Record<string, string> | undefined)?.cookie ?? '')
    const id = cookie.includes('a-session') ? 'uid-a' : cookie.includes('b-session') ? 'uid-b' : 'uid-c'
    const name = cookie.includes('a-session') ? 'Alice' : cookie.includes('b-session') ? 'Bob' : 'Carol'
    return { ok: true, json: async () => ({ data: { name, user_id_str: id } }) } as Response
  }))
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

describe('batched sealing primitives', () => {
  it('round-trips many secrets in one call, in request order', () => {
    const plaintexts = [
      Buffer.from('first', 'utf8'),
      Buffer.from('second', 'utf8'),
      Buffer.from('third', 'utf8'),
    ]
    const sealed = sealAccountSecrets(plaintexts)
    expect(sealed).toHaveLength(3)
    const opened = unsealAccountSecrets(sealed)
    expect(opened.map((blob) => blob?.toString('utf8'))).toEqual(['first', 'second', 'third'])
  })

  it('keeps every other verdict when one blob cannot be opened', () => {
    const sealed = sealAccountSecrets([
      Buffer.from('alpha', 'utf8'),
      Buffer.from('beta', 'utf8'),
      Buffer.from('gamma', 'utf8'),
    ])
    // Flip a byte inside the second blob's ciphertext: the auth tag must reject
    // it, and the batch must still answer for the first and third.
    const tampered = Buffer.from(sealed[1] as Buffer)
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] as number) ^ 0xff
    const opened = unsealAccountSecrets([sealed[0] as Buffer, tampered, sealed[2] as Buffer])
    expect(opened[0]?.toString('utf8')).toBe('alpha')
    expect(opened[1]).toBeUndefined()
    expect(opened[2]?.toString('utf8')).toBe('gamma')
  })

  it('answers an empty request without starting anything', () => {
    expect(unsealAccountSecrets([])).toEqual([])
    expect(sealAccountSecrets([])).toEqual([])
  })

  it('reports a foreign blob as unopened rather than throwing', () => {
    const opened = unsealAccountSecrets([Buffer.from('not a sealed session at all', 'utf8')])
    expect(opened).toEqual([undefined])
  })
})

describe('roster reads through the batch', () => {
  it('serves every pool member from one pass', async () => {
    const a = await registerLoggedInAccount(SESSION_A)
    const b = await registerLoggedInAccount(SESSION_B)
    const c = await registerLoggedInAccount(SESSION_C)
    expect(setAccountPool({ ids: [a.id ?? '', b.id ?? '', c.id ?? ''], autoSwitch: true }).ok).toBe(true)

    // A cold cache is the case that used to spawn one child per account.
    invalidateAccountCredentialCache()
    const roster = accountCandidates()
    expect(roster).toHaveLength(3)
    expect(roster.map((entry) => entry.credentials.header)).toEqual([
      expect.stringContaining('c-session'),
      expect.stringContaining('a-session'),
      expect.stringContaining('b-session'),
    ])
  })

  it('drops only the account whose blob is unreadable', async () => {
    const a = await registerLoggedInAccount(SESSION_A)
    const b = await registerLoggedInAccount(SESSION_B)
    expect(setAccountPool({ ids: [a.id ?? '', b.id ?? ''], autoSwitch: true }).ok).toBe(true)

    // Corrupt one sealed session in place, the way a truncated file or a
    // foreign machine's copy would.
    const path = join(home, '.dsh', 'doubao-accounts.json')
    const registry = JSON.parse(readFileSync(path, 'utf8')) as {
      accounts: Array<{ id: string; sealed: string }>
    }
    const victim = registry.accounts.find((account) => account.id === b.id)
    if (victim !== undefined) victim.sealed = Buffer.from('garbage').toString('base64')
    writeFileSync(path, JSON.stringify(registry), 'utf8')
    resetAccountsCache()
    invalidateAccountCredentialCache()

    const roster = accountCandidates()
    expect(roster.map((entry) => entry.id)).toEqual([a.id])
    // The row itself survives, so the user still sees which account needs a scan.
    expect(listAccounts().accounts).toHaveLength(2)
  })

  it('exports every readable account and counts the rest as skipped', async () => {
    const a = await registerLoggedInAccount(SESSION_A)
    const b = await registerLoggedInAccount(SESSION_B)
    const path = join(home, '.dsh', 'doubao-accounts.json')
    const registry = JSON.parse(readFileSync(path, 'utf8')) as {
      accounts: Array<{ id: string; sealed: string }>
    }
    const victim = registry.accounts.find((account) => account.id === b.id)
    if (victim !== undefined) victim.sealed = ''
    writeFileSync(path, JSON.stringify(registry), 'utf8')
    resetAccountsCache()
    invalidateAccountCredentialCache()

    const { backup, skipped } = exportAccounts()
    expect(skipped).toBe(1)
    expect(backup.accounts.map((entry) => entry.label)).toEqual([expect.any(String)])
    expect(backup.accounts[0]?.header).toContain('a-session')
    expect(a.id).toBeTruthy()
  })
})

describe('the batched helper keeps the single path\'s boundaries', () => {
  const source = readFileSync(new URL('../src/doubao-auth.ts', import.meta.url), 'utf8')

  it('still never inherits the whole host environment', () => {
    expect(source).not.toContain('...process.env')
  })

  it('still resolves PowerShell by absolute path', () => {
    expect(source).not.toMatch(/spawnSync\(\s*'powershell\.exe'/)
  })

  it('still hands the payload over stdin rather than argv or the environment', () => {
    expect(source).toContain("input: blobs.map((blob) => blob.toString('base64')).join('\\n')")
    expect(source).toContain('[Console]::In.ReadToEnd()')
  })

  it('falls back per blob instead of trusting a short batch answer', () => {
    expect(source).toContain('dpapiCallBatch')
    expect(source).toContain('answered ${results.length}/${expected} items')
  })
})
