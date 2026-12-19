/**
 * Account registry, backup/import and activity log.
 *
 * These are behavioural tests against a temp HOME. Upstream identity is the
 * only network edge, and it is stubbed: importing a session must be verified,
 * but the verification logic itself lives in `fetchAccountIdentity` and is not
 * what this file is testing.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  accountCandidates,
  activeAccountCredentials,
  activeAccountId,
  exportAccounts,
  importAccounts,
  invalidateAccountCredentialCache,
  listAccounts,
  registerLoggedInAccount,
  removeAccount,
  resetAccountsCache,
  setAccountPool,
  setActiveAccount,
} from '../src/doubao-accounts.ts'
import {
  clearActivities,
  listActivities,
  recordActivity,
  resetActivityCache,
} from '../src/doubao-activity.ts'

const SESSION_A = new Map<string, string>([
  ['sessionid', 'a-session'],
  ['sessionid_ss', 'a-session-ss'],
  ['sid_tt', 'a-sid'],
  ['uid_tt', 'a-uid'],
  ['sid_guard', 'a|1700000000|2592000|"x"'],
  ['ttwid', 'a-ttwid'],
])

const SESSION_B = new Map<string, string>([
  ['sessionid', 'b-session'],
  ['sessionid_ss', 'b-session-ss'],
  ['sid_tt', 'b-sid'],
  ['uid_tt', 'b-uid'],
  ['sid_guard', 'b|1700000000|2592000|"x"'],
])

let home: string
let savedHome: string | undefined
let savedProfile: string | undefined

beforeEach(() => {
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  home = mkdtempSync(join(tmpdir(), 'dsh-doubao-accounts-'))
  process.env.HOME = home
  delete process.env.USERPROFILE
  mkdirSync(join(home, '.dsh'), { recursive: true })
  resetAccountsCache()
  resetActivityCache()
  invalidateAccountCredentialCache()
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const cookie = String((init?.headers as Record<string, string> | undefined)?.cookie ?? '')
    const a = cookie.includes('a-session')
    return {
      ok: true,
      json: async () => ({
        data: { name: a ? 'Alice' : 'Bob', user_id_str: a ? 'uid-a' : 'uid-b' },
      }),
    } as Response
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

describe('account registry', () => {
  it('persists a first account, seals the session, and makes it active', async () => {
    const result = await registerLoggedInAccount(SESSION_A)
    expect(result.ok).toBe(true)
    expect(result.created).toBe(true)

    const view = listAccounts()
    expect(view.accounts).toHaveLength(1)
    expect(view.accounts[0]?.signedIn).toBe(true)
    expect(view.activeAccountId).toBe(result.id)
    expect(activeAccountId()).toBe(result.id)

    const raw = readFileSync(join(home, '.dsh', 'doubao-accounts.json'), 'utf8')
    expect(raw).not.toContain('a-session')
    expect(raw).not.toContain('sid_tt')
  })

  it('merges a repeated sign-in of the same user instead of adding a duplicate', async () => {
    const first = await registerLoggedInAccount(SESSION_A)
    const second = await registerLoggedInAccount(SESSION_A)
    expect(second.created).toBe(false)
    expect(second.id).toBe(first.id)
    expect(listAccounts().accounts).toHaveLength(1)
  })

  it('keeps candidates active-first and removes accounts', async () => {
    const first = await registerLoggedInAccount(SESSION_A)
    const second = await registerLoggedInAccount(SESSION_B)
    expect(listAccounts().accounts).toHaveLength(2)
    expect(accountCandidates()[0]?.id).toBe(second.id)

    expect(setActiveAccount(first.id ?? '').ok).toBe(true)
    expect(accountCandidates()[0]?.id).toBe(first.id)

    removeAccount(second.id ?? '')
    expect(listAccounts().accounts).toHaveLength(1)
  })

  it('adds a pool account without stealing the active one', async () => {
    // The 「扫码登录新账号」 flow: the scanned account joins the pool but the
    // account the user is currently using must not change.
    const first = await registerLoggedInAccount(SESSION_A)
    const second = await registerLoggedInAccount(SESSION_B, { makeActive: false, joinPool: true })
    expect(second.created).toBe(true)
    const view = listAccounts()
    expect(view.accounts).toHaveLength(2)
    expect(view.activeAccountId).toBe(first.id)
    expect(view.accounts.find((account) => account.id === second.id)?.active).toBe(false)
    expect(view.accounts.find((account) => account.id === second.id)?.inPool).toBe(true)
    expect(view.poolIds).toContain(second.id)
    expect(accountCandidates()[0]?.id).toBe(first.id)
  })

  it('lets the first scanned account become active even from the add-account flow', async () => {
    const only = await registerLoggedInAccount(SESSION_A, { makeActive: false, joinPool: true })
    expect(listAccounts().activeAccountId).toBe(only.id)
  })

  it('does not fall back to the legacy file after the last account is removed', async () => {
    const first = await registerLoggedInAccount(SESSION_A)
    expect(activeAccountCredentials().ok).toBe(true)
    removeAccount(first.id ?? '')
    // A registry that exists but is empty is a deliberate signed-out state: the
    // deleted session must not come back through the legacy mirror.
    expect(activeAccountCredentials().ok).toBe(false)
  })

  it('requires a healthy pool member before enabling auto-switch', async () => {
    await registerLoggedInAccount(SESSION_A)
    expect(setAccountPool({ ids: [], autoSwitch: true }).ok).toBe(false)
    const view = listAccounts()
    const id = view.accounts[0]?.id ?? ''
    expect(setAccountPool({ ids: [id], autoSwitch: true }).ok).toBe(true)
    expect(listAccounts().autoSwitch).toBe(true)
  })
})

describe('account backup', () => {
  it('exports portable plaintext and imports it back with read-only verification', async () => {
    await registerLoggedInAccount(SESSION_A)
    const { backup, skipped } = exportAccounts()
    expect(skipped).toBe(0)
    expect(backup.accounts).toHaveLength(1)
    expect(backup.accounts[0]?.header).toContain('sessionid=')

    // Fresh registry: keep the same HOME but delete the file, as if this were
    // another machine. The imported session is verified before it is stored.
    rmSync(join(home, '.dsh', 'doubao-accounts.json'))
    resetAccountsCache()
    const imported = await importAccounts(backup)
    expect(imported.ok).toBe(true)
    expect(imported.added).toBe(1)
    expect(imported.failed).toHaveLength(0)
    expect(listAccounts().accounts).toHaveLength(1)
  })

  it('rejects a backup entry that lacks a core cookie without calling upstream', async () => {
    const imported = await importAccounts({
      format: 'dsh-connect-doubao-plus.accounts',
      version: 1,
      exportedAt: Date.now(),
      accounts: [{
        label: 'half',
        header: 'sessionid=only',
        pairs: [['sessionid', 'only']],
        savedAt: Date.now(),
        userId: null,
        nickname: null,
      }],
    })
    expect(imported.ok).toBe(true)
    expect(imported.added).toBe(0)
    expect(imported.failed[0]?.reason).toContain('sessionid_ss')
  })
})

describe('activity log', () => {
  it('keeps newest first, strips control characters, and clears', () => {
    recordActivity({ category: 'account', outcome: 'info', title: 'first' })
    recordActivity({ category: 'account', outcome: 'error', title: 'second\u0000', detail: 'x'.repeat(900) })
    const rows = listActivities()
    expect(rows).toHaveLength(2)
    expect(rows[0]?.title.startsWith('second')).toBe(true)
    expect(rows[0]?.title).not.toContain('\u0000')
    expect((rows[0]?.detail?.length ?? 0)).toBeLessThanOrEqual(500)
    expect(listActivities({ onlyErrors: true })).toHaveLength(1)
    clearActivities()
    expect(listActivities()).toHaveLength(0)
  })

  it('survives a corrupted activity file by starting empty', () => {
    writeFileSync(join(home, '.dsh', 'doubao-activity.json'), '{not json', { mode: 0o600 })
    resetActivityCache()
    expect(listActivities()).toEqual([])
    recordActivity({ category: 'quota', outcome: 'info', title: 'still works' })
    expect(listActivities()).toHaveLength(1)
    expect(existsSync(join(home, '.dsh', 'doubao-activity.json'))).toBe(true)
  })
})
