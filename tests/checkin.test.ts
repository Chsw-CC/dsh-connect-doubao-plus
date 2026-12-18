/**
 * The check-in layer: protocol mapping, idempotency and the day boundary.
 *
 * Check-in is the one feature whose failures are all ALLOWED to be quiet, which
 * is exactly why the quiet has to be pinned: a broken parser may not look like
 * "this account has no activity", and a scheduler must not retry a dead session
 * into a loop. None of that is visible in a happy-path test.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CHECKIN_SEALED,
  beijingDayKey,
  claimDoubaoCheckin,
  invalidateCheckinCache,
  readCheckinCooldown,
  readDoubaoCheckin,
  startDoubaoAutoCheckin,
} from '../src/doubao-checkin.ts'
import { CheckinBrowserError } from '../src/doubao-checkin-browser.ts'
import { listActivities, resetActivityCache } from '../src/doubao-activity.ts'

/**
 * While the check-in surface is SEALED the module refuses before touching the
 * network, so every behavioural test below would assert on a local refusal.
 * They are skipped rather than deleted: they are the specification to satisfy
 * once the claim flow gains its landing/report step and the seal is lifted.
 */
const SEALED_REASON = 'check-in is sealed: postCampaign refuses before the network'

/**
 * A signed-in session, unconditionally.
 *
 * `readDoubaoCheckin` resolves the account through `loadDoubaoCredentials`, which
 * unseals a real file from `~/.dsh`. Without this stub every mapping test below
 * short-circuits into `needs_login` on a machine that has never scanned the QR
 * code — i.e. on CI and on every contributor who is not the maintainer. The
 * assertions are about protocol handling (idempotency, the 710012001 code, the
 * day boundary), none of which involves a live account.
 */
const browserClaim = vi.hoisted(() => ({ impl: vi.fn() }))
const authState = vi.hoisted(() => ({ session: 'test' }))

vi.mock('../src/doubao-checkin-browser.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-checkin-browser.ts')>()
  return {
    ...actual,
    claimCheckinWithBrowser: (...args: Parameters<typeof actual.claimCheckinWithBrowser>) => browserClaim.impl(...args),
  }
})

vi.mock('../src/doubao-auth.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-auth.ts')>()
  return {
    ...actual,
    loadDoubaoCredentials: () => ({
      ok: true,
      header: `sessionid=${authState.session}; ttwid=test; msToken=test`,
      pairs: new Map([['sessionid', authState.session], ['ttwid', 'test'], ['msToken', 'test']]),
    }),
  }
})

/** A panel body in the shape the live endpoint returns. */
function panelBody(options: { checked?: boolean; days?: number } = {}) {
  return {
    code: 0,
    data: {
      progress: { total_amount: 10550 },
      tasks: [
        { task_kind: 'c2b_guide' },
        {
          task_kind: 'daily_signin',
          daily_checkin: {
            checked_in_today: options.checked === true,
            continuous_days: options.days ?? 27,
            reward: { reward_amount: 200, reward_type: 'quota_grant' },
          },
        },
      ],
    },
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

let calls: string[]
/** Per-test cooldown file, so no test inherits another's refusal. */
let statePath: string
/** Per-test HOME, so `recordActivity` never appends to the maintainer's own log. */
let home: string
const originalHome = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME }

beforeEach(() => {
  calls = []
  authState.session = 'test'
  browserClaim.impl.mockReset()
  home = mkdtempSync(join(tmpdir(), 'dsh-doubao-checkin-home-'))
  process.env.USERPROFILE = home
  process.env.HOME = home
  resetActivityCache()
  statePath = join(tmpdir(), `checkin-state-${String(process.pid)}-${String(Math.random()).slice(2)}.json`)
  process.env.DSH_DOUBAO_CHECKIN_STATE = statePath
  rmSync(statePath, { force: true })
  invalidateCheckinCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
  invalidateCheckinCache()
  delete process.env.DSH_DOUBAO_CHECKIN_STATE
  rmSync(statePath, { force: true })
  rmSync(home, { recursive: true, force: true })
  if (originalHome.USERPROFILE === undefined) delete process.env.USERPROFILE
  else process.env.USERPROFILE = originalHome.USERPROFILE
  if (originalHome.HOME === undefined) delete process.env.HOME
  else process.env.HOME = originalHome.HOME
})

describe('beijingDayKey', () => {
  it('rolls over at Beijing midnight, not UTC midnight', () => {
    // 2026-11-17T15:59:59Z is 23:59:59 Beijing on the 17th.
    expect(beijingDayKey(Date.parse('2026-11-17T15:59:59Z'))).toBe('2026-11-17')
    // One second later it is the 18th in Beijing, still the 17th in UTC.
    expect(beijingDayKey(Date.parse('2026-11-17T16:00:00Z'))).toBe('2026-11-18')
    expect(beijingDayKey(Date.parse('2026-11-17T16:00:00Z')).slice(0, 10)).not.toBe('2026-11-17')
  })
})

describe.skipIf(CHECKIN_SEALED)('readDoubaoCheckin', () => {
  it('reports a claimed day with its streak and grant', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      calls.push(String(input))
      return jsonResponse(panelBody({ checked: true, days: 27 }))
    }))
    const view = await readDoubaoCheckin({ force: true })
    expect(view.outcome).toBe('already')
    expect(view.checkedInToday).toBe(true)
    expect(view.continuousDays).toBe(27)
    expect(view.rewardAmount).toBe(200)
    expect(view.totalAmount).toBe(10550)
    // The campaign param set, NOT the chat one: aid 497858 is what this surface keys on.
    expect(calls[0]).toContain('aid=497858')
    expect(calls[0]).not.toContain('582478')
  })

  it('reports an unclaimed day without calling the claim endpoint', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(panelBody({ checked: false })))
    vi.stubGlobal('fetch', fetchMock)
    const view = await readDoubaoCheckin({ force: true })
    // 'pending', not 'failed': the panel answered and the day is simply unclaimed.
    // Filing it under 'failed' made a healthy panel indistinguishable from one
    // the server refused, and 'failed' is the one outcome the scheduler retries.
    expect(view.outcome).toBe('pending')
    expect(view.checkedInToday).toBe(false)
    expect(view.error).toBe('今日还未领取')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(calls.some((url) => url.includes('landing/checkin'))).toBe(false)
  })

  it('caches pending and no_task reads without sharing them across accounts', async () => {
    const fetchMock = vi.fn(async (_input: string | URL, init?: RequestInit) => {
      const cookie = String((init?.headers as Record<string, string> | undefined)?.cookie ?? '')
      return jsonResponse(panelBody({ checked: cookie.includes('sessionid=other') }))
    })
    vi.stubGlobal('fetch', fetchMock)

    expect((await readDoubaoCheckin()).outcome).toBe('pending')
    expect((await readDoubaoCheckin()).outcome).toBe('pending')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    authState.session = 'other'
    expect((await readDoubaoCheckin()).outcome).toBe('already')
    expect((await readDoubaoCheckin()).outcome).toBe('already')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // A's successful pending read is still cached independently; it is neither
    // replaced by nor confused with B's claimed state.
    authState.session = 'test'
    expect((await readDoubaoCheckin()).outcome).toBe('pending')
    expect(fetchMock).toHaveBeenCalledTimes(2)
  }, 10_000)

  it('caches a definitive no_task panel read for the status TTL', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ code: 0, data: { tasks: [] } }))
    vi.stubGlobal('fetch', fetchMock)
    expect((await readDoubaoCheckin()).outcome).toBe('no_task')
    expect((await readDoubaoCheckin()).outcome).toBe('no_task')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('turns a dead session into needs_login, not into an error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 710012001 })))
    const view = await readDoubaoCheckin({ force: true })
    expect(view.outcome).toBe('needs_login')
    expect(view.ok).toBe(false)
    expect(view.error).toContain('登录')
  })

  it('treats 710010702 as a system error, not as "no activity"', async () => {
    // Measured 2026-12-04: the claim answered {code:710010702,msg:'系统错误'}
    // while the same session's panel read streak 9 and a 200 grant. Calling that
    // "no activity" told the user their account lacks the feature, which is the
    // one answer retrying can never fix.
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 710010702, msg: '系统错误' })))
    const view = await readDoubaoCheckin({ force: true })
    expect(view.outcome).toBe('failed')
    expect(view.ok).toBe(false)
  })

  it('remembers a refusal across a restart instead of re-asking the same door', async () => {
    // Measured 2026-12-04: six probes inside a minute got the claim endpoint
    // answering 710010702 for everything, the user's own click included. The
    // in-memory cooldown died with the process, so a host restart (or the card
    // button, which never goes through the scheduler) walked straight back in.
    const fetchMock = vi.fn(async () => jsonResponse({ code: 710010702, msg: '系统错误' }))
    vi.stubGlobal('fetch', fetchMock)
    await readDoubaoCheckin({ force: true })
    expect(readCheckinCooldown()).toBeGreaterThan(Date.now())

    // "Restart": memory is gone, the file is not.
    invalidateCheckinCache()
    fetchMock.mockClear()
    const second = await readDoubaoCheckin({ force: true })
    expect(second.outcome).toBe('failed')
    expect(second.error).toContain('冷却')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('survives padding that is not the panel', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 0, data: {} })))
    const view = await readDoubaoCheckin({ force: true })
    expect(view.outcome).toBe('no_task')
    expect(view.ok).toBe(false)
  })

  it('degrades a transport failure to failed instead of throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    const view = await readDoubaoCheckin({ force: true })
    expect(view.outcome).toBe('failed')
    expect(view.ok).toBe(false)
  })

  it('coalesces concurrent reads into one request', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(panelBody({ checked: true })))
    vi.stubGlobal('fetch', fetchMock)
    const [a, b, c] = await Promise.all([readDoubaoCheckin(), readDoubaoCheckin(), readDoubaoCheckin()])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(a.fetchedAt).toBe(b.fetchedAt)
    expect(b.fetchedAt).toBe(c.fetchedAt)
  })
})

describe.skipIf(CHECKIN_SEALED)('claimDoubaoCheckin', () => {
  it('maps a fresh browser grant to claimed and enriches from the panel', async () => {
    browserClaim.impl.mockResolvedValue({ status: 'claimed', reward: 200 })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(panelBody({ checked: true }))))
    const view = await claimDoubaoCheckin()
    expect(view.outcome).toBe('claimed')
    expect(view.ok).toBe(true)
    expect(view.rewardAmount).toBe(200)
    expect(view.continuousDays).toBe(27)
    // The direct claim endpoint is never called: the page owns that request.
    expect(calls.some((url) => url.includes('landing/checkin'))).toBe(false)
    const args = browserClaim.impl.mock.calls[0]?.[0] as { session: { cookie: string }; directory: string }
    expect(args.session.cookie).toContain('sessionid=test')
    expect(args.directory).toContain('checkin-browser')
  })

  it('maps an idempotent replay to already, not to a second grant', async () => {
    browserClaim.impl.mockResolvedValue({ status: 'already', reward: 200 })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(panelBody({ checked: true }))))
    const view = await claimDoubaoCheckin()
    expect(view.outcome).toBe('already')
    expect(view.ok).toBe(true)
  })

  it('maps an unavailable activity to no_task without pretending it failed', async () => {
    browserClaim.impl.mockResolvedValue({ status: 'unavailable' })
    const view = await claimDoubaoCheckin()
    expect(view.outcome).toBe('no_task')
    expect(view.ok).toBe(false)
  })

  it('turns a dead session in the browser into needs_login', async () => {
    browserClaim.impl.mockRejectedValue(new CheckinBrowserError('豆包未接受当前登录会话，请重新登录。', 'SESSION_EXPIRED', 401))
    const view = await claimDoubaoCheckin()
    expect(view.outcome).toBe('needs_login')
    expect(view.ok).toBe(false)
  })

  it('keeps an unconfirmed click retryable instead of claiming success', async () => {
    browserClaim.impl.mockRejectedValue(new CheckinBrowserError('尚未确认签到及奖励结果。', 'CHECKIN_UNCONFIRMED'))
    const view = await claimDoubaoCheckin()
    expect(view.outcome).toBe('failed')
    expect(view.ok).toBe(false)
    expect(view.error).toContain('尚未确认')
  })
})

describe.skipIf(CHECKIN_SEALED)('startDoubaoAutoCheckin', () => {
  it('stops after the daily attempt budget instead of launching a browser every tick', async () => {
    browserClaim.impl.mockRejectedValue(new CheckinBrowserError('上游暂时失败', 'CHECKIN_UPSTREAM_ERROR'))
    // The scheduler reads the panel first; make that read fail so the browser
    // path is the one exercised (and no real network request is made).
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    const seen: string[] = []
    const handle = startDoubaoAutoCheckin({
      enabled: () => true,
      onResult: (view) => seen.push(view.outcome),
      tickMs: 60_000,
      firstTickMs: 60_000,
      maxAttempts: 2,
      retryGapMs: 0,
    })
    await handle.runNow()
    await handle.runNow()
    const third = await handle.runNow()
    handle.stop()
    expect(seen).toEqual(['failed', 'failed'])
    expect(third).toBeNull()
  })

  it('leaves an hour between failed attempts', async () => {
    browserClaim.impl.mockRejectedValue(new CheckinBrowserError('上游暂时失败', 'CHECKIN_UPSTREAM_ERROR'))
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    const handle = startDoubaoAutoCheckin({
      enabled: () => true,
      tickMs: 60_000,
      firstTickMs: 60_000,
      maxAttempts: 3,
      retryGapMs: 60_000,
    })
    await handle.runNow()
    const second = await handle.runNow()
    handle.stop()
    expect(second).toBeNull()
    expect(browserClaim.impl).toHaveBeenCalledTimes(1)
  })

  it('does not call out at all while disabled', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(panelBody({ checked: false })))
    vi.stubGlobal('fetch', fetchMock)
    const handle = startDoubaoAutoCheckin({
      enabled: () => false,
      tickMs: 10,
      firstTickMs: 0,
    })
    const result = await handle.runNow()
    handle.stop()
    expect(result).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('claims once and then leaves the day settled', async () => {
    let claimed = false
    browserClaim.impl.mockImplementation(async () => { claimed = true; return { status: 'claimed', reward: 200 } })
    const fetchMock = vi.fn(async () => jsonResponse(panelBody({ checked: claimed })))
    vi.stubGlobal('fetch', fetchMock)
    const seen: string[] = []
    const handle = startDoubaoAutoCheckin({
      enabled: () => true,
      onResult: (view) => seen.push(view.outcome),
      tickMs: 10,
      firstTickMs: 0,
    })
    await handle.runNow()
    const second = await handle.runNow()
    handle.stop()
    expect(seen).toEqual(['claimed'])
    expect(second).toBeNull()
    // Exactly one success row for the day, written only when the grant landed.
    expect(listActivities().filter((e) => e.category === 'checkin')).toHaveLength(1)
    expect(listActivities()[0]?.title).toBe('自动签到成功')
  })

  it('settles each account independently after an automatic account switch', async () => {
    const claimedSessions = new Set<string>()
    browserClaim.impl.mockImplementation(async () => {
      claimedSessions.add(authState.session)
      return { status: 'claimed', reward: 200 }
    })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(panelBody({ checked: claimedSessions.has(authState.session) }))))
    const seen: string[] = []
    const handle = startDoubaoAutoCheckin({
      enabled: () => true,
      onResult: (view) => seen.push(view.outcome),
      tickMs: 60_000,
      firstTickMs: 60_000,
    })

    await handle.runNow()
    authState.session = 'other'
    const second = await handle.runNow()
    const repeat = await handle.runNow()
    handle.stop()

    expect(second?.outcome).toBe('claimed')
    expect(repeat).toBeNull()
    expect(seen).toEqual(['claimed', 'claimed'])
    expect(browserClaim.impl).toHaveBeenCalledTimes(2)
  }, 10_000)

  it('does not relaunch the browser or log a row when a restart finds today already claimed', async () => {
    // Reproduces the repeated "自动签到已领取" wall: `settledDayByAccount` is
    // in-memory, so a host restart forgot the day. The old sweep went straight
    // to a browser claim, got the idempotent 'already' answer, and recorded a
    // fresh success row each time.
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(panelBody({ checked: true }))))
    const seen: string[] = []
    const handle = startDoubaoAutoCheckin({
      enabled: () => true,
      onResult: (view) => seen.push(view.outcome),
      tickMs: 60_000,
      firstTickMs: 60_000,
    })
    const first = await handle.runNow()
    const second = await handle.runNow()
    handle.stop()
    expect(first).toBeNull()
    expect(second).toBeNull()
    expect(browserClaim.impl).not.toHaveBeenCalled()
    expect(seen).toEqual([])
    expect(listActivities().filter((e) => e.category === 'checkin')).toEqual([])
  })

  it('does not log an already-claimed outcome as a new check-in success', async () => {
    // Panel read failed (not decisive) → browser claim runs, but between the
    // two reads another device claimed: the browser answers 'already'. That is
    // not a grant this process landed, so no success row may be written.
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValue(jsonResponse(panelBody({ checked: true })))
    vi.stubGlobal('fetch', fetchMock)
    browserClaim.impl.mockResolvedValue({ status: 'already', reward: 200 })
    const handle = startDoubaoAutoCheckin({
      enabled: () => true,
      tickMs: 60_000,
      firstTickMs: 60_000,
    })
    const result = await handle.runNow()
    handle.stop()
    expect(result?.outcome).toBe('already')
    expect(listActivities().filter((e) => e.category === 'checkin')).toEqual([])
  })
})
