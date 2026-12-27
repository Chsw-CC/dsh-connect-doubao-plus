/**
 * Doubao daily check-in (每日签到, +200 quota) and its once-a-day scheduler.
 *
 * Two upstream calls, both POST, both plain cookie auth:
 *
 *   POST /alice/ug/campaign/v3/detail/       read the task panel
 *   POST /alice/ug/campaign/landing/checkin  claim; idempotent server-side
 *
 * Verified 2026-11-17 against a live account with this plugin's own sealed
 * session: the panel answered code 0 with checked_in_today true, streak 27,
 * reward 200; a REPLAYED claim answered idempotent true and reward_amount 200
 * without granting a second time. That idempotency is what makes running the
 * claim on a scheduler safe -- the worst case for a redundant attempt is a
 * no-op, never a double grant.
 *
 * THE PARAM SET IS NOT THE CHAT ONE. These endpoints belong to the PC web
 * activity surface: aid 497858 (the chat surface uses 582478) plus the
 * doubao_pc_version pair. Sent the chat parameter set they answer HTTP 200
 * with code 1 and an EMPTY body -- a success-shaped failure that reads as
 * "no activity" rather than as a bug. Only the query differs; the headers are
 * shared, and buildHeaders() goes through verbatim.
 *
 * NOTHING HERE THROWS. Check-in is a bonus, never the product: an endpoint that
 * moves or renames a field must degrade to one quiet line in the card while
 * chat, image generation and the quota panel keep working.
 *
 * @module dsh-connect-doubao-plus/checkin
 */
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { loadDoubaoCredentials, type DoubaoCredentials } from './doubao-auth.ts'
import { readBrowserFingerprint } from './doubao-auth-browser.ts'
import {
  CheckinBrowserError,
  claimCheckinWithBrowser,
} from './doubao-checkin-browser.ts'
import {
  listAccounts,
  loadAccountCredentials,
  prefetchAccountCredentials,
} from './doubao-accounts.ts'
import { homeDir } from './doubao-profile.ts'
import { recordActivity } from './doubao-activity.ts'
import { buildHeaders } from './doubao-upstream.ts'
import { gatewayWebCredentials } from './doubao-credential-fallback.ts'

export const CHECKIN_ORIGIN = 'https://www.doubao.com'

/** Panel read: today's state, the streak and the lifetime total. */
export const CHECKIN_DETAIL_ENDPOINT = `${CHECKIN_ORIGIN}/alice/ug/campaign/v3/detail/`

/** Claim. Idempotent server-side: a replay answers idempotent true. */
export const CHECKIN_CLAIM_ENDPOINT = `${CHECKIN_ORIGIN}/alice/ug/campaign/landing/checkin`

/** Campaign group this client is enrolled in; the claim carries it as scene. */
export const CHECKIN_CAMPAIGN_GROUP = 'pc_incentive_task_mvp_v3'

/**
 * The check-in surface is ENABLED again — through the official activity page.
 *
 * History: this flag sealed a direct-HTTP claim that could never work. The
 * claim endpoint is only one half of the page's own flow (`landing/report`
 * records the click, `landing/checkin` performs it), and the page additionally
 * refuses a claim whose click was synthesised by script. Calling the claim
 * alone answered `710010702 系统错误` for every body shape.
 *
 * The flow now lives in `doubao-checkin-browser.ts`: a disposable headless
 * browser loads the official page with the saved session, the page's own SDK
 * builds the request, a native CDP mouse event clicks the real button, and
 * exactly one claim request is allowed through. The HTTP path below still
 * reads the panel (cheap, no browser) and is used for status and enrichment.
 */
export const CHECKIN_SEALED = false

/** Where the last refusal cooldown is remembered across host restarts. */
const CHECKIN_STATE_FILENAME = 'dsh-connect-doubao.checkin.json'

/** Where disposable check-in browsers keep their profiles. */
export function checkinBrowserDir(): string {
  return join(homeDir(), '.dsh', 'checkin-browser')
}

/** How long one browser-driven claim may take before it is abandoned. */
const CHECKIN_BROWSER_TIMEOUT_MS = 90_000

/** Ceiling on one check-in call, in ms. It is a bonus; it never owns the turn. */
export const CHECKIN_REQUEST_TIMEOUT_MS = 15_000

/** How long a panel read is reused, in ms. */
export const CHECKIN_STATUS_TTL_MS = 60_000

/** How often the scheduler looks at the clock, in ms. Cheap: the key is local. */
export const CHECKIN_TICK_MS = 10 * 60 * 1000

/**
 * Automatic retry budget.
 *
 * A failed claim is usually transient, but each attempt now costs a real
 * browser launch and a request against the account's risk surface. Retrying
 * every tick turned one bad afternoon into dozens of attempts; the budget is
 * three per Beijing day, with an hour between failures. Manual presses are
 * never limited by this.
 */
export const CHECKIN_AUTO_MAX_ATTEMPTS = 3
export const CHECKIN_AUTO_RETRY_GAP_MS = 60 * 60 * 1000

/** First look after startup, in ms, so a host booted at noon still claims today. */
export const CHECKIN_FIRST_TICK_MS = 45 * 1000

/**
 * Non-secret PC-web activity identity.
 *
 * NOT the chat surface's `CLIENT_PARAMS`: `aid` must be 497858 there is no
 * `client_platform`, and `doubao_device_platform` is `web` rather than
 * `desktop`. Verified on 2026-11-17 -- the chat set answers `code: 1` with an
 * empty body on the same cookie, this set answers the panel.
 *
 * The empty `device_id` / `region` / `sys_region` are part of the shape, not an
 * omission: filling them in with the desktop ids made the panel answer `code: 2`.
 */
export const CAMPAIGN_PARAMS: Readonly<Record<string, string>> = {
  version_code: '20800',
  language: 'zh',
  device_platform: 'web',
  doubao_device_platform: 'web',
  aid: '497858',
  real_aid: '497858',
  pkg_type: 'release_version',
  pc_version: '2.32.6',
  doubao_pc_version: '5.72.66',
  samantha_web: '1',
  web_platform: 'desktop',
  'use-olympus-account': '1',
  web_tab_id: '0',
  web_id: '7677868049198630415',
  tea_uuid: '2697515174213273',
  device_id: '',
  region: '',
  sys_region: '',
}

/** "This cookie is dead" -- distinct from "this account has no such task". */
const CODE_LOGIN_INVALID = 710012001

/**
 * The server's generic "system error" business code.
 *
 * NOT "this account has no check-in activity". Measured 2026-12-04: a claim
 * answered `{code:710010702, msg:'系统错误', message:'system error'}` while the
 * panel for the SAME session read checked_in_today false, streak 9 and a 200
 * grant -- the activity plainly existed. The same code is the documented
 * generic failure elsewhere in this plugin (see doubao-upstream's task-runtime
 * notes), so it must degrade to `failed` and stay retryable.
 *
 * Reporting it as "no activity" told the user their account does not have the
 * feature, which is the one wrong answer retrying cannot recover from.
 */
const CODE_SYSTEM_ERROR = 710010702

/** What the card shows. Every value is produced here; nothing is passed through. */
export type DoubaoCheckinOutcome =
  /** Just claimed: the +200 landed on this call. */
  | 'claimed'
  /** Already claimed today -- by the user, an earlier attempt, or the scheduler. */
  | 'already'
  /** The session is gone. Only a fresh QR sign-in fixes it; retrying cannot. */
  | 'needs_login'
  /** Signed in, but this account has no check-in activity (work / Feishu account). */
  | 'no_task'
  /**
   * The panel answered and the grant is still unclaimed today.
   *
   * Distinct from `failed`: nothing went wrong, there is simply nothing to show
   * yet. The scheduler treats `failed` as retryable and everything else as
   * settled, so filing "not claimed yet" under `failed` made a healthy panel
   * look like a broken one -- and a reader of the JSON had no way to tell
   * "the server refused" from "nobody has pressed the button".
   */
  | 'pending'
  /** Switched off in code for now; the card shows nothing for this. */
  | 'sealed'
  /** Not claimable right now, or anything else went wrong. */
  | 'failed'

/** One reading of the check-in panel. Numbers and an enum, never a credential. */
export interface DoubaoCheckinView {
  ok: boolean
  outcome: DoubaoCheckinOutcome
  /** Consecutive days claimed, as the panel reports them. */
  continuousDays: number | null
  /** True once today's grant has landed; null when the panel could not be read. */
  checkedInToday: boolean | null
  /** The day's grant -- a quota amount, not a currency. */
  rewardAmount: number | null
  /** `quota_grant` today; kept as text because the panel may add kinds. */
  rewardType: string | null
  /** Lifetime total the panel shows above the streak. */
  totalAmount: number | null
  /** Beijing day this reading describes, `YYYY-MM-DD`. */
  day: string
  /** Epoch ms of this read. */
  fetchedAt: number
  /** Short non-secret reason for `failed` / `needs_login`, else null. */
  error: string | null
  /**
   * Which credential source served this reading: the plugin's own sealed
   * browser session (`web`) or the companion gateway's identity
   * (`gateway-fallback`). Absent for sealed/sealed-adjacent outcomes.
   */
  credentialSource?: 'web' | 'gateway'
  /** Live progress lines from an in-flight browser claim, newest last. */
  progress?: string[]
  /** Account that produced this view when the scheduler sweeps the pool. */
  accountId?: string
  account?: string | null
}

/* ------------------------------------------------------------------ *
 * Day boundary
 * ------------------------------------------------------------------ */

/**
 * Beijing is the account's day boundary, so it is the scheduler's too.
 *
 * Computed from the UTC epoch by shifting it and reading the UTC date back: that
 * is correct for every instant, with no DST table and no `Intl` locale
 * dependency (a host is free to run with a trimmed ICU).
 */
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

export function beijingDayKey(now: number = Date.now()): string {
  return new Date(now + BEIJING_OFFSET_MS).toISOString().slice(0, 10)
}

function campaignQueryUrl(endpoint: string): string {
  const params = new URLSearchParams(CAMPAIGN_PARAMS)
  return `${endpoint}?${params.toString()}`
}

/**
 * Credentials for a check-in call: the plugin's sealed browser session first,
 * then the companion gateway's identity (same machine, local file read).
 *
 * Returns the source next to the credentials so the view can say where the
 * session came from — a gateway fallback that works today can be gone tomorrow
 * (gateway not running), and the card should not imply otherwise.
 */
function resolveCheckinCredentials(
  explicit?: DoubaoCredentials,
): { credentials: DoubaoCredentials; source: 'web' | 'gateway' } | { credentials: undefined; source: 'none'; reason: string } {
  const sealed = explicit ?? loadDoubaoCredentials()
  if (sealed.ok) return { credentials: sealed, source: 'web' }
  const fallback = gatewayWebCredentials()
  if (fallback.ok && fallback.credentials !== undefined) {
    return { credentials: fallback.credentials, source: 'gateway' }
  }
  return {
    credentials: undefined,
    source: 'none',
    reason: sealed.reason ?? fallback.reason ?? '还没有可用的网页会话',
  }
}

/**
 * Live progress of the most recent browser claim, for the card to poll.
 *
 * The claim POST is held open for the whole browser run, so a second request
 * channel is needed to show movement: the card polls GET /checkin while the
 * claim is in flight and these lines are what it renders. Newest last, capped.
 */
const PROGRESS_LINES_MAX = 12
let progressLines: string[] = []
let progressAt = 0
let claimInFlight = false

/** Record one progress line (dedup consecutive repeats). */
function pushProgress(line: string): void {
  if (progressLines[progressLines.length - 1] === line) return
  progressLines.push(line)
  if (progressLines.length > PROGRESS_LINES_MAX) {
    progressLines = progressLines.slice(-PROGRESS_LINES_MAX)
  }
  progressAt = Date.now()
}

/**
 * Read a field that arrives as a number OR a formatted string.
 *
 * The panel formats some amounts for display ("10,550") and sends others raw. A
 * parse that only handled one shape would report the streak -- or the grant --
 * as null while the data was right there.
 */
function numberOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[^0-9.-]/g, ''))
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null
}

type CampaignReply =
  | { kind: 'json'; body: Record<string, unknown> }
  /** Missing credentials, code 710012001, or HTTP 401/403: one fix, one message. */
  | { kind: 'needs_login'; error: string }
  /** Temporarily switched off in code; never reaches the network. */
  | { kind: 'sealed'; error: string }
  /** The cookie works but the account has no such activity. */
  | { kind: 'no_task'; error: string }
  | { kind: 'failed'; error: string }

/**
 * POST one campaign call.
 *
 * Never throws: every failure mode is a value the card can render, because the
 * alternative -- an exception -- trips the card's error boundary and blanks the
 * whole slot over a bonus nobody asked for.
 */
/**
 * Minimum gap between two campaign calls, in ms.
 *
 * These endpoints are a BONUS surface with no retry budget of their own: a burst
 * of probes (a debugger, a card that re-renders, a scheduler tick landing next
 * to a manual press) reaches the same account-level risk control that gates
 * chat, and once that fires the manual button fails too. Measured 2026-12-04:
 * six variant probes inside a minute were enough to get the claim endpoint
 * answering 710010702 for everything, including the user's own click.
 */
const CAMPAIGN_MIN_GAP_MS = 3_000

/** How long to stop calling the campaign surface after a refusal, in ms. */
const CAMPAIGN_COOLDOWN_MS = 15 * 60 * 1000

let lastCampaignAt = 0
let campaignBlockedUntil = 0

/* ------------------------------------------------------------------ *
 * Persisted refusal cooldown
 * ------------------------------------------------------------------ */

/**
 * Where the refusal cooldown is remembered across host restarts.
 *
 * Overridable so a test run never reads or writes the real file: a leaked
 * cooldown would silence the next run, and a test would silence the card.
 */
export function checkinStateFilePath(): string {
  const override = process.env.DSH_DOUBAO_CHECKIN_STATE
  if (typeof override === 'string' && override !== '') return override
  return join(homeDir(), '.dsh', CHECKIN_STATE_FILENAME)
}

/** Epoch ms until which the campaign surface must not be touched, 0 for none. */
export function readCheckinCooldown(): number {
  try {
    const parsed = JSON.parse(readFileSync(checkinStateFilePath(), 'utf-8')) as {
      blockedUntil?: unknown
    }
    const until = parsed.blockedUntil
    return typeof until === 'number' && Number.isFinite(until) && until > 0 ? until : 0
  } catch {
    return 0
  }
}

/** Remember a refusal cooldown so a restart does not walk back into it. */
export function writeCheckinCooldown(until: number, reason: string | null): void {
  const path = checkinStateFilePath()
  const temp = `${path}.${String(process.pid)}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(temp, `${JSON.stringify({ blockedUntil: until, reason, at: Date.now() }, null, 2)}\n`, 'utf-8')
    renameSync(temp, path)
  } catch {
    try { unlinkSync(temp) } catch { /* already gone */ }
    // Best effort: the in-memory cooldown still holds for this process.
  }
}

/** Drop the persisted cooldown. Called once a claim actually succeeds. */
function clearCheckinCooldown(): void {
  try { unlinkSync(checkinStateFilePath()) } catch { /* absent */ }
}

/**
 * Arm the cooldown in memory AND on disk.
 *
 * The in-memory timer alone died with the process, so a restart -- or the card's
 * own button, which does not go through the scheduler -- re-asked the same closed
 * door immediately, which is the stampede the cooldown exists to prevent.
 */
function armCampaignCooldown(reason: string | null): void {
  campaignBlockedUntil = Date.now() + CAMPAIGN_COOLDOWN_MS
  writeCheckinCooldown(campaignBlockedUntil, reason)
}

/**
 * True when a refusal happened recently enough that we must not call again.
 *
 * The file is consulted whenever memory says "not blocked", so the record
 * survives a restart. One small read per campaign call is free: those calls are
 * already spaced by {@link CAMPAIGN_MIN_GAP_MS}.
 */
function campaignCoolingDown(): boolean {
  if (Date.now() < campaignBlockedUntil) return true
  const remembered = readCheckinCooldown()
  if (remembered > Date.now()) {
    campaignBlockedUntil = remembered
    return true
  }
  return false
}

async function postCampaign(
  endpoint: string,
  body: Readonly<Record<string, unknown>>,
  resolvedCredentials?: DoubaoCredentials,
): Promise<CampaignReply> {
  // Sealed: refuse before any credential read or network call, so a scheduler
  // tick, a card render and a manual press all become local no-ops.
  if (CHECKIN_SEALED) {
    return { kind: 'sealed', error: '签到功能已暂时封存：领取接口单独调用会被服务端拒绝，需要补上 report 步骤后再启用。' }
  }
  if (campaignCoolingDown()) {
    const minutes = Math.max(1, Math.ceil((campaignBlockedUntil - Date.now()) / 60_000))
    return { kind: 'failed', error: `签到接口冷却中，约 ${String(minutes)} 分钟后再试。本次没有发出请求。` }
  }
  const credentials = resolvedCredentials ?? loadDoubaoCredentials()
  if (!credentials.ok) {
    return {
      kind: 'needs_login',
      error: credentials.reason ?? '还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。',
    }
  }

  const wait = Math.max(0, lastCampaignAt + CAMPAIGN_MIN_GAP_MS - Date.now())
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
  lastCampaignAt = Date.now()

  let response: Response
  try {
    response = await fetch(campaignQueryUrl(endpoint), {
      method: 'POST',
      headers: buildHeaders(credentials, { 'content-type': 'application/json' }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CHECKIN_REQUEST_TIMEOUT_MS),
    })
  } catch (error: unknown) {
    const name = (error as { name?: unknown }).name
    const message = name === 'TimeoutError' || name === 'AbortError'
      ? `豆包签到接口 ${String(Math.round(CHECKIN_REQUEST_TIMEOUT_MS / 1000))} 秒未响应`
      : String((error as Error)?.message ?? 'network error')
    return { kind: 'failed', error: message.slice(0, 160) }
  }

  if (response.status === 401 || response.status === 403) {
    return {
      kind: 'needs_login',
      error: `豆包拒绝了这次签到请求（HTTP ${String(response.status)}），请重新扫码登录`,
    }
  }
  if (!response.ok) {
    return { kind: 'failed', error: `豆包签到接口 HTTP ${String(response.status)}` }
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    return { kind: 'failed', error: '豆包签到接口返回的不是 JSON' }
  }
  if (payload === null || typeof payload !== 'object') {
    return { kind: 'failed', error: '豆包签到接口返回了意外的结构' }
  }

  const envelope = payload as { code?: unknown; msg?: unknown; message?: unknown; data?: unknown }
  const code = numberOf(envelope.code)
  if (code === CODE_LOGIN_INVALID) {
    return { kind: 'needs_login', error: '豆包登录已过期，请重新扫码登录一次' }
  }
  if (code === CODE_SYSTEM_ERROR) {
    // A generic system error from THIS surface is the shape an account-level
    // risk refusal takes, so stop touching it for a while instead of letting a
    // scheduler tick hammer the endpoint every ten minutes.
    armCampaignCooldown(`系统错误 ${String(code)}`)
    return {
      kind: 'failed',
      error: `豆包签到接口返回「系统错误」（${String(code)}）：上游拒绝了这次领取，多为账号级风控，已暂停 ${String(Math.round(CAMPAIGN_COOLDOWN_MS / 60_000))} 分钟。不是账号没有该活动。`,
    }
  }
  if (code !== 0) {
    const hint = textOf(envelope.msg) ?? textOf(envelope.message) ?? ''
    return {
      kind: 'failed',
      error: `豆包签到接口返回异常：${hint === '' ? '无错误信息' : hint}（code ${String(code ?? '?')}）`,
    }
  }
  const data = envelope.data
  const record = data !== null && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  return { kind: 'json', body: record }
}

/* ------------------------------------------------------------------ *
 * Panel parsing
 * ------------------------------------------------------------------ */

/**
 * Task kinds that mean "the daily check-in".
 *
 * Two spellings are accepted because the panel is the only place that names it
 * and a rename upstream must not read as "this account has no check-in" -- the
 * one answer that would make the card hide the button forever with no error.
 */
const DAILY_TASK_KINDS = new Set(['daily_signin', 'daily_checkin'])

interface RawDaily {
  checked_in_today?: unknown
  continuous_days?: unknown
  last_checkin_date?: unknown
  reward?: unknown
}

function dailyOf(body: Record<string, unknown>): RawDaily | undefined {
  const tasks = Array.isArray(body.tasks) ? body.tasks : []
  for (const entry of tasks) {
    if (entry === null || typeof entry !== 'object') continue
    const task = entry as { task_kind?: unknown; daily_checkin?: unknown; daily_signin?: unknown }
    if (typeof task.task_kind !== 'string' || !DAILY_TASK_KINDS.has(task.task_kind)) continue
    const daily = task.daily_checkin ?? task.daily_signin
    if (daily !== null && daily !== undefined && typeof daily === 'object') return daily as RawDaily
    // A daily task with no nested block still exists; report it as not claimed.
    return {}
  }
  return undefined
}

function rewardOf(daily: RawDaily): { amount: number | null; type: string | null } {
  const reward = daily.reward
  if (reward === null || reward === undefined || typeof reward !== 'object') {
    return { amount: null, type: null }
  }
  const value = reward as { reward_amount?: unknown; reward_type?: unknown }
  return { amount: numberOf(value.reward_amount), type: textOf(value.reward_type) }
}

/* ------------------------------------------------------------------ *
 * Reads
 * ------------------------------------------------------------------ */

/**
 * Panel state is account-scoped. A single global cache showed A's "已签到" after
 * an automatic switch to B, and a single settledDay suppressed B's scheduler run.
 * Session ids are used only as in-memory keys and are never logged or returned.
 */
const cachedByAccount = new Map<string, DoubaoCheckinView>()
const claimedDayByAccount = new Map<string, string>()
const inFlightByAccount = new Map<string, Promise<DoubaoCheckinView>>()
const CHECKIN_ACCOUNT_CACHE_LIMIT = 32

function checkinAccountKey(credentials: DoubaoCredentials): string {
  if (!credentials.ok) return 'signed-out'
  return credentials.pairs.get('sessionid')
    ?? credentials.pairs.get('sessionid_ss')
    ?? credentials.header
}

function rememberAccountValue<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  if (map.size <= CHECKIN_ACCOUNT_CACHE_LIMIT) return
  const oldest = map.keys().next().value
  if (oldest !== undefined) map.delete(oldest)
}

/** Forget the cache. Used by account switching, the card's claim and by tests. */
export function invalidateCheckinCache(): void {
  cachedByAccount.clear()
  claimedDayByAccount.clear()
  inFlightByAccount.clear()
  // The campaign throttle is module state too: leaving it armed would let one
  // refusal strand every later call, which in a test run means the fixtures
  // after the first one silently see a cooldown instead of their own stub.
  lastCampaignAt = 0
  // Memory only. The persisted cooldown is NOT cleared here: this runs on cache
  // invalidation (account switch) and in tests, neither of which is evidence
  // that the upstream stopped refusing. Only a real claim clears it.
  campaignBlockedUntil = 0
}

function view(
  outcome: DoubaoCheckinOutcome,
  day: string,
  extra: Partial<DoubaoCheckinView> = {},
): DoubaoCheckinView {
  return {
    ok: outcome === 'claimed' || outcome === 'already',
    outcome,
    continuousDays: null,
    checkedInToday: null,
    rewardAmount: null,
    rewardType: null,
    totalAmount: null,
    day,
    fetchedAt: Date.now(),
    error: null,
    ...extra,
    // Live claim progress rides every view so the card can poll GET /checkin
    // while the claim POST is held open. Absent once the run settles.
    ...(claimInFlight ? { progress: [...progressLines] } : {}),
  }
}

/** Read the panel. Cached for {@link CHECKIN_STATUS_TTL_MS} unless `force`. */
export async function readDoubaoCheckin(
  options: { force?: boolean; credentials?: DoubaoCredentials } = {},
): Promise<DoubaoCheckinView> {
  const now = Date.now()
  const day = beijingDayKey(now)
  const resolved = resolveCheckinCredentials(options.credentials)
  const credentials = resolved.credentials
  const accountKey = credentials === undefined ? 'anonymous' : checkinAccountKey(credentials)
  const cached = cachedByAccount.get(accountKey)

  // A grant this process landed itself needs no confirmation for the rest of the
  // day: the server is idempotent, so re-reading could only agree.
  if (options.force !== true && claimedDayByAccount.get(accountKey) === day && cached !== undefined) {
    return cached
  }
  if (options.force !== true && cached !== undefined && now - cached.fetchedAt < CHECKIN_STATUS_TTL_MS) {
    return cached
  }
  const pending = inFlightByAccount.get(accountKey)
  if (pending !== undefined) return pending

  const run = (async (): Promise<DoubaoCheckinView> => {
    if (credentials === undefined) {
      return view('needs_login', day, { error: resolved.reason })
    }
    const credentialSource: 'web' | 'gateway' = resolved.source as 'web' | 'gateway'
    const reply = await postCampaign(CHECKIN_DETAIL_ENDPOINT, {
      campaign_group_code: CHECKIN_CAMPAIGN_GROUP,
    }, credentials)
    if (reply.kind === 'sealed') return view('sealed', day, { error: reply.error })
    if (reply.kind === 'needs_login') return view('needs_login', day, { error: reply.error })
    if (reply.kind === 'no_task') return view('no_task', day, { error: reply.error })
    if (reply.kind === 'failed') return view('failed', day, { error: reply.error })

    const daily = dailyOf(reply.body)
    if (daily === undefined) {
      return view('no_task', day, {
        error: '豆包账号里没有「每日签到」任务（企业 / 飞书账号没有这个玩法）',
      })
    }
    const reward = rewardOf(daily)
    const checkedInToday = daily.checked_in_today === true
    const progress = reply.body.progress
    return view(checkedInToday ? 'already' : 'pending', day, {
      continuousDays: numberOf(daily.continuous_days),
      checkedInToday,
      rewardAmount: reward.amount,
      rewardType: reward.type,
      totalAmount: numberOf(progress !== null && typeof progress === 'object' ? (progress as { total_amount?: unknown }).total_amount : undefined),
      // "Not claimed yet" is not a failure: the panel simply has nothing to
      // report until the button (or the scheduler) fires.
      error: checkedInToday ? null : '今日还未领取',
    })
  })()

  inFlightByAccount.set(accountKey, run)
  try {
    const result = await run
    const stamped: DoubaoCheckinView = {
      ...result,
      ...(result.outcome === 'needs_login' ? {} : { credentialSource: resolved.source as 'web' | 'gateway' }),
    }
    // Cache only definitive panel reads. Pending/no_task are successful states,
    // not transport failures; needs_login/failed stay uncached so a repaired
    // session is visible immediately. The TTL is short enough for a new activity.
    if (stamped.ok || stamped.outcome === 'pending' || stamped.outcome === 'no_task') {
      rememberAccountValue(cachedByAccount, accountKey, stamped)
    }
    return stamped
  } finally {
    if (inFlightByAccount.get(accountKey) === run) inFlightByAccount.delete(accountKey)
  }
}

function checkinErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message === '' ? '未知错误' : message.slice(0, 300)
}

/**
 * Read the signed-in account id over HTTP, best-effort.
 *
 * The browser flow compares this id before and after the click, so a session
 * that was silently swapped for another account can never claim on the wrong
 * one. When the read fails the flow still verifies that the page is signed in
 * and that the id stayed stable across the claim.
 */
async function readAccountUserId(credentials: DoubaoCredentials): Promise<string | undefined> {
  try {
    const response = await fetch(
      `${CHECKIN_ORIGIN}/passport/account/info/v2/?aid=497858&device_platform=web`,
      {
        method: 'GET',
        headers: buildHeaders(credentials, { accept: 'application/json' }),
        signal: AbortSignal.timeout(5_000),
        redirect: 'error',
      },
    )
    if (!response.ok) return undefined
    const body = await response.json() as {
      data?: { user_id_str?: unknown; user_id?: unknown; uid?: unknown }
    }
    const raw = body.data?.user_id_str ?? body.data?.user_id ?? body.data?.uid
    if (typeof raw === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(raw)) return raw
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return String(raw)
  } catch {
    /* Identity is an extra guard, not the product. */
  }
  return undefined
}

/**
 * Claim today's grant through the official page in a disposable browser.
 *
 * The direct claim endpoint is never called: alone it is refused with
 * `710010702`, because the page's own flow reports the click before claiming
 * and the upstream rejects a synthesised click. The browser module forwards
 * exactly one real click's claim; this function only maps its result.
 *
 * The follow-up HTTP panel read is best-effort enrichment (streak, lifetime
 * total) and never turns a confirmed claim into an error.
 */
export async function claimDoubaoCheckin(options: {
  /** Explicit credentials, so the account-pool scheduler can claim another member. */
  credentials?: DoubaoCredentials
  /** Optional uid guard; defaults to the uid read from `credentials`. */
  expectedUserId?: string
} = {}): Promise<DoubaoCheckinView> {
  const day = beijingDayKey()
  if (CHECKIN_SEALED) {
    return view('sealed', day, { error: '签到功能已暂时封存，需要补上 report 步骤后再启用。' })
  }
  const resolved = resolveCheckinCredentials(options.credentials)
  const credentials = resolved.credentials
  if (credentials === undefined) {
    return view('needs_login', day, { error: resolved.reason })
  }
  const accountKey = checkinAccountKey(credentials)

  const expectedUserId = options.expectedUserId ?? await readAccountUserId(credentials)
  const fingerprint = readBrowserFingerprint()

  // Live progress for the card: the claim POST is held open for the whole
  // browser run, so the card polls GET /checkin and reads these lines.
  claimInFlight = true
  progressLines = []
  pushProgress(resolved.source === 'gateway'
    ? '未找到本插件网页会话，改用豆包网关身份签到'
    : '使用本插件网页会话签到')

  let result: Awaited<ReturnType<typeof claimCheckinWithBrowser>>
  try {
    result = await claimCheckinWithBrowser({
      session: {
        cookie: credentials.header,
        ...(fingerprint?.userAgent !== undefined ? { userAgent: fingerprint.userAgent } : {}),
      },
      ...(expectedUserId !== undefined ? { expectedUserId } : {}),
      directory: checkinBrowserDir(),
      timeoutMs: CHECKIN_BROWSER_TIMEOUT_MS,
      onProgress: pushProgress,
    })
  } catch (error: unknown) {
    claimInFlight = false
    if (error instanceof CheckinBrowserError) {
      // A risk refusal or a throttle on this surface is account-level: stop
      // touching the campaign endpoints for a while instead of letting the
      // scheduler walk back into it every ten minutes.
      if (error.code === 'RISK_CONTROL' || error.code === 'RATE_LIMITED') {
        armCampaignCooldown(`${error.code}：${error.message}`)
      } else if (error.code === 'CHECKIN_UPSTREAM_ERROR' && /710010702/.test(error.message)) {
        // The browser path classifies 710010702 as a generic upstream error, but
        // it is the same account-level refusal that postCampaign arms the
        // cooldown for. Stop the rest of the pool from walking into the same
        // closed door.
        armCampaignCooldown(`710010702：${error.message}`)
      }
      if (error.code === 'SESSION_EXPIRED' || error.code === 'IDENTITY_INCOMPLETE') {
        return view('needs_login', day, { error: error.message })
      }
      return view('failed', day, { error: error.message })
    }
    return view('failed', day, { error: checkinErrorMessage(error) })
  }
  claimInFlight = false

  if (result.status === 'unavailable') {
    return view('no_task', day, {
      error: '豆包没有向这个账号提供「每日签到」任务（企业 / 飞书账号没有这个玩法）',
    })
  }

  const outcome: DoubaoCheckinOutcome = result.status === 'claimed' ? 'claimed' : 'already'
  // The surface answered with a real claim, so the refusal cooldown -- the one
  // written to disk by an earlier refusal in a previous process -- is spent.
  clearCheckinCooldown()
  invalidateCheckinCache()
  const enriched = await readDoubaoCheckin({ force: true, credentials })
    .then((fresh) => (fresh.checkedInToday === null ? undefined : fresh))
    .catch(() => undefined)

  const claimed = view(outcome, day, {
    continuousDays: enriched?.continuousDays ?? null,
    checkedInToday: true,
    rewardAmount: result.reward ?? enriched?.rewardAmount ?? null,
    rewardType: enriched?.rewardType ?? 'quota_grant',
    totalAmount: enriched?.totalAmount ?? null,
  })
  rememberAccountValue(cachedByAccount, accountKey, claimed)
  rememberAccountValue(claimedDayByAccount, accountKey, day)
  return claimed
}

/* ------------------------------------------------------------------ *
 * Once-a-day scheduler
 * ------------------------------------------------------------------ */

export interface DoubaoAutoCheckinHandle {
  /** Stop the timer. Safe to call twice. */
  stop(): void
  /** Run one sweep now, regardless of the tick. Returns the last account view, or null when skipped. */
  runNow(): Promise<DoubaoCheckinView | null>
}

/**
 * Claim once per Beijing day, while enabled.
 *
 * The scheduler keeps NO on-disk "done today" flag, on purpose: the panel itself
 * says whether today is claimed, so a restart mid-day simply looks again and
 * finds either a job to do or `already`. Persisting the flag would add a second
 * source of truth that is wrong in exactly the case that matters -- a day having
 * rolled over while the host was off.
 *
 * Skips are outcomes, not silence:
 *   - disabled       -> no request at all
 *   - settled today  -> claimed / already / needs_login / no_task are not retried
 *   - failed         -> RETRIED on the next tick, because that is usually transient
 *
 * `needs_login` is deliberately settled: no amount of retrying mints a session,
 * and an hourly failure would only bury the one message that tells the user what
 * to do.
 */
export function startDoubaoAutoCheckin(deps: {
  enabled: () => boolean
  onResult?: (view: DoubaoCheckinView) => void
  tickMs?: number
  firstTickMs?: number
  /** @internal Test overrides for the retry budget. */
  maxAttempts?: number
  retryGapMs?: number
  /** Gap between two accounts in the pool sweep, in ms. */
  interAccountMinMs?: number
  interAccountMaxMs?: number
  /** Test seam for the inter-account sleep. */
  sleep?: (ms: number) => Promise<void>
}): DoubaoAutoCheckinHandle {
  const tickMs = deps.tickMs ?? CHECKIN_TICK_MS
  const firstTickMs = deps.firstTickMs ?? CHECKIN_FIRST_TICK_MS
  const maxAttempts = deps.maxAttempts ?? CHECKIN_AUTO_MAX_ATTEMPTS
  const retryGapMs = deps.retryGapMs ?? CHECKIN_AUTO_RETRY_GAP_MS
  // The campaign endpoints are an account-level risk surface: back-to-back
  // claims for every pool member look like one burst from the same egress IP.
  // Keep a random gap and stop the sweep as soon as the global cooldown fires.
  const interAccountMinMs = deps.interAccountMinMs ?? 4_000
  const interAccountMaxMs = deps.interAccountMaxMs ?? 12_000
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const settledDayByAccount = new Map<string, string>()
  const attemptsByAccount = new Map<string, {
    day: string
    attempts: number
    lastAttemptAt: number
    lastFailed: boolean
  }>()
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  type SweepTarget = {
    id: string
    label: string | null
    userId: string | null
    load: () => DoubaoCredentials | undefined
  }

  const accountsToCheck = (): SweepTarget[] => {
    const view = listAccounts()
    if (view.ok && view.accounts.length > 0) {
      const targets = view.accounts
        .filter((account) => account.signedIn && (account.inPool || account.active))
        .map((account) => ({
          id: account.id,
          label: account.label,
          userId: account.userId,
          load: () => loadAccountCredentials(account.id),
        }))
      if (targets.length > 0) return targets
    }
    // No registry / no pool member: keep the old single-session behaviour.
    return [{
      id: '__active__',
      label: null,
      userId: null,
      // Legacy single-session path keeps its gateway identity fallback.
      load: () => resolveCheckinCredentials().credentials,
    }]
  }

  /** Common inter-account pacing for every target that was actually visited. */
  const waitBeforeNext = async (index: number, targets: readonly SweepTarget[]): Promise<void> => {
    if (index >= targets.length - 1 || stopped || campaignCoolingDown()) return
    const span = Math.max(0, interAccountMaxMs - interAccountMinMs)
    const gap = interAccountMinMs + Math.floor(Math.random() * (span + 1))
    if (gap > 0) await sleep(gap)
  }

  /** Re-confirm pool eligibility immediately before acting on a pool member. */
  const stillEligible = (target: SweepTarget): boolean => {
    if (target.id === '__active__') return true
    const view = listAccounts()
    if (!view.ok) return false
    const current = view.accounts.find((account) => account.id === target.id)
    return current !== undefined && current.signedIn && (current.inPool || current.active)
  }

  const sweep = async (): Promise<DoubaoCheckinView | null> => {
    if (stopped) return null
    if (!deps.enabled()) return null
    const day = beijingDayKey()
    try {
      prefetchAccountCredentials()
    } catch { /* the registry may be unavailable; load() falls back below */ }
    const targets = accountsToCheck()
    let lastResult: DoubaoCheckinView | null = null
    for (let index = 0; index < targets.length; index += 1) {
      if (stopped) break
      if (!deps.enabled()) break
      if (campaignCoolingDown()) break
      const target = targets[index]!
      if (!stillEligible(target)) {
        await waitBeforeNext(index, targets)
        continue
      }
      const credentials = target.load()
      // The legacy single-session path has no stable account id; key its state
      // by the session, exactly like the caches above, so switching accounts
      // still settles each session independently.
      const stateKey = target.id === '__active__'
        ? (credentials !== undefined ? checkinAccountKey(credentials) : '__active__')
        : target.id
      if (settledDayByAccount.get(stateKey) === day) {
        await waitBeforeNext(index, targets)
        continue
      }
      let state = attemptsByAccount.get(stateKey)
      if (state === undefined || state.day !== day) {
        state = { day, attempts: 0, lastAttemptAt: 0, lastFailed: false }
        attemptsByAccount.set(stateKey, state)
      }
      if (state.attempts >= maxAttempts) {
        await waitBeforeNext(index, targets)
        continue
      }
      // Only a FAILED attempt is rate-limited; the first attempt of a fresh day
      // runs immediately even if yesterday ended in failure.
      if (state.lastFailed && Date.now() - state.lastAttemptAt < retryGapMs) {
        await waitBeforeNext(index, targets)
        continue
      }

      if (credentials === undefined || !credentials.ok) {
        // A local credential load failure is not a server-side answer for the day.
        // Never settle it, so a retry or re-login can recover on the same day.
        await waitBeforeNext(index, targets)
        continue
      }

      /**
       * Ask the panel first (cheap HTTP, no browser), per account.
       *
       * Without this, a host restart forgot `settledDayByAccount` and the next
       * tick launched a disposable browser just to learn the day was already
       * claimed. The replay is idempotent server-side, so no second grant was
       * issued — but the scheduler then recorded "自动签到已领取" AGAIN, and every
       * restart (this host restarts often) added another check-in row to 活动记录
       * for the same day. Reading the panel turns that into a quiet no-op.
       *
       * A panel read that merely failed ('failed') is not decisive: fall through
       * to the browser claim, which is the path that can actually confirm a grant.
       */
      const panel = await readDoubaoCheckin({ credentials }).catch(() => undefined)
      if (campaignCoolingDown()) break
      if (panel !== undefined && (panel.outcome === 'already'
        || panel.outcome === 'no_task' || panel.outcome === 'sealed')) {
        rememberAccountValue(settledDayByAccount, stateKey, day)
        await waitBeforeNext(index, targets)
        continue
      }

      state.attempts += 1
      state.lastAttemptAt = Date.now()

      const result = await claimDoubaoCheckin({
        credentials,
        ...(typeof target.userId === 'string' && target.userId !== ''
          ? { expectedUserId: target.userId }
          : {}),
      }).catch(
        () => view('failed', day, { error: 'claim threw' }),
      )
      const annotated: DoubaoCheckinView = {
        ...result,
        accountId: target.id,
        account: target.label,
      }
      lastResult = annotated
      // Only a grant THIS process landed is news worth a row. An 'already' here
      // means the day was claimed elsewhere (e.g. the user pressed the button in
      // the client) — recording it was what turned repeated restarts into a wall
      // of identical check-in entries.
      if (result.outcome === 'claimed') {
        recordActivity({
          category: 'checkin',
          outcome: 'success',
          title: '自动签到成功',
          detail: result.rewardAmount === null ? result.day : `${result.day} · +${result.rewardAmount}`,
          source: 'auto',
          ...(target.id === '__active__' ? {} : { accountId: target.id }),
          ...(target.label === null ? {} : { accountLabel: target.label }),
        })
      } else if (result.outcome === 'failed') {
        recordActivity({
          category: 'checkin',
          outcome: 'error',
          title: '自动签到失败',
          detail: result.error ?? 'failed',
          suggestion: '稍后会自动重试；连续失败可在豆包客户端确认登录态。',
          source: 'auto',
          ...(target.id === '__active__' ? {} : { accountId: target.id }),
          ...(target.label === null ? {} : { accountLabel: target.label }),
        })
      }
      deps.onResult?.(annotated)
      // 'failed' stays unsettled on purpose: a transport blip must not cost the
      // day's grant, so a later tick may try again -- within the budget above.
      // Everything else is a definite answer for the day.
      state.lastFailed = result.outcome === 'failed'
      // needs_login is recoverable the same day after a re-scan; do not settle it.
      if (result.outcome !== 'failed' && result.outcome !== 'needs_login') {
        rememberAccountValue(settledDayByAccount, stateKey, day)
      }
      await waitBeforeNext(index, targets)
    }
    return lastResult
  }

  const schedule = (delay: number): void => {
    if (stopped) return
    timer = setTimeout(() => {
      void sweep().finally(() => schedule(tickMs))
    }, delay)
    timer.unref?.()
  }
  schedule(firstTickMs)

  return {
    stop: () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
    runNow: sweep,
  }
}
