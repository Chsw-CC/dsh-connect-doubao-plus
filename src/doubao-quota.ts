/**
 * Doubao quota.
 *
 * Doubao does NOT expose rate-limit headers on the chat endpoint — there is no
 * `x-ratelimit-*` and no `x-event-states-limit`. The authoritative source is a
 * separate summary endpoint that the desktop app calls on launch.
 *
 * It reports `window_limit_groups[].window_limits[]`, where each entry is one
 * rolling consumption window:
 *
 *   window_type 3 -> bonus quota     (a promotional grant from `incentive_quota_section`,
 *                                     with an expiry but no start: "activity bonus quota")
 *   window_type 4 -> monthly quota   (observed 2026-11-16 on 免费体验: `start_time` 0,
 *                                     `end_time` ~8.75 days out — starts on first use)
 *
 *   window_type 1 (5-hour) and 2 (weekly) existed on older plan shapes
 *   (lengths 18e6 / 604.8e6 ms verified then); current accounts no longer
 *   report them and the plugin no longer models them.
 *
 * The window length was confirmed arithmetically from the server's own
 * timestamps rather than inferred from the UI, so the mapping is pinned.
 */
import { loadDoubaoCredentials, type DoubaoCredentials } from './doubao-auth.ts'
import { activeAccountId } from './doubao-accounts.ts'
import { buildHeaders, buildQueryUrl, QUOTA_ENDPOINT } from './doubao-upstream.ts'
import { gatewayConfig, gatewayEnabled } from './doubao-gateway.ts'

/** Quota results are cached briefly so a chatty session does not hammer the API. */
export const QUOTA_TTL_MS = 5 * 60 * 1000

/**
 * Ceiling on one quota read, in ms.
 *
 * Short on purpose: the panel is a convenience, and a turn must not wait on it.
 * Ten seconds is longer than the endpoint has ever taken and short enough that
 * a black-holed connection costs one slow turn instead of a hung host.
 */
export const QUOTA_REQUEST_TIMEOUT_MS = 10_000

export type QuotaWindowType = 'monthly' | 'incentive'

export interface QuotaWindow {
  type: QuotaWindowType
  /** Raw window_type from the server. */
  windowType: number
  /** Percent of this window already consumed, 0-100. */
  usedPercent: number
  /** Percent still available, 0-100. */
  remainingPercent: number
  /** Epoch ms when this window resets. Drives the countdown. */
  resetsAt: number
  /** Epoch ms when the window opened. */
  startedAt: number
  /** Window length in ms, derived from the server's own timestamps. */
  windowMs: number
  /**
   * True when the server sent NO window timestamps at all.
   *
   * Doubao zeroes `start_time`/`end_time` for some plans, and silently
   * inventing "opened when you looked, resets one period from now" produced a
   * countdown that was wrong by up to a week — the user reads "resets in 6 days"
   * for a window that may reset in twenty minutes. When the instant is unknown
   * the UI says so instead.
   */
  resetUnknown?: boolean
  /** Raw consumed amount, when the server reports it (a "2,100"-style string). */
  usedAmount?: number
  /** Server-provided group name, e.g. 「活动赠送额度」. */
  label?: string
  /**
   * True when the window has no start instant because it begins counting on
   * first use. Doubao renders this as 「开始使用后计时」.
   */
  startsOnUse?: boolean
  /** Raw entitlement total, same shape as {@link usedAmount}. */
  totalAmount?: number
}

export interface DoubaoQuota {
  /** True when Doubao reports all entitlements exhausted. */
  exhausted: boolean
  windows: QuotaWindow[]
  /** Subscription identity, when the account has one. */
  plan?: string
  planActive?: boolean
  /** Epoch ms when this reading was taken. */
  fetchedAt: number
  /** Populated when the quota could not be read. */
  error?: string
}

interface RawWindowLimit {
  window_type?: number
  item_type?: number
  used_percent?: number
  less_than_one_percent?: boolean
  start_time?: number
  end_time?: number
  /** Formatted strings, e.g. "2,100". Present even when used_percent is not. */
  total_amount?: string | number
  used_amount?: string | number
}

/**
 * Parse one of the server's amount fields.
 *
 * They arrive as formatted strings ("2,100"), and they are the only source of a
 * percentage for the plans that omit `used_percent`. Returns undefined rather
 * than NaN so callers can tell "no data" from "zero".
 */
function parseAmount(value: string | number | undefined): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const digits = value.replace(/[^0-9.]/g, '')
  if (digits === '') return undefined
  const parsed = Number(digits)
  return Number.isFinite(parsed) ? parsed : undefined
}

function mapWindowType(value: number): QuotaWindowType | undefined {
  // window_type 1 (5-hour) and 2 (weekly) are deliberately NOT modeled: the
  // plans this fork targets stopped reporting them (2026-11-16, 免费体验 only
  // sends window_type 4). Dropping the buckets keeps the type and every card
  // row honest instead of rendering permanent nulls.
  if (value === 3) return 'incentive'
  if (value === 4) return 'monthly'
  return undefined
}

/**
 * Convert one server window into the shape the UI consumes.
 *
 * Three shapes are observed:
 *
 * - both timestamps present: a rolling window with a real reset instant;
 * - both zero: the window has not started yet (Doubao renders
 *   「开始使用后计时」); the reset instant is unknown and MUST NOT be invented;
 * - only `end_time`: a promotional grant with an expiry but no start.
 *
 * Reconstructing a missing start from the nominal window length used to make
 * the card count down to a moment the server never sent — off by up to a week.
 */
export function normalizeWindow(raw: RawWindowLimit, label?: string): QuotaWindow | undefined {
  const type = raw.window_type === undefined ? undefined : mapWindowType(raw.window_type)
  if (!type) return undefined
  const start = raw.start_time ?? 0
  const end = raw.end_time ?? 0
  const usedAmount = parseAmount(raw.used_amount)
  const totalAmount = parseAmount(raw.total_amount)
  // used_percent wins when the server sends it; amounts are the fallback for the
  // plans that only report them.
  const fromAmounts =
    usedAmount !== undefined && totalAmount !== undefined && totalAmount > 0
      ? Math.min(100, Math.max(0, (usedAmount / totalAmount) * 100))
      : undefined
  const used = typeof raw.used_percent === 'number' ? raw.used_percent : (fromAmounts ?? 0)
  const base = {
    type,
    windowType: raw.window_type as number,
    usedPercent: used,
    remainingPercent: Math.max(0, 100 - used),
    ...(label === undefined || label === '' ? {} : { label }),
    ...(usedAmount === undefined ? {} : { usedAmount }),
    ...(totalAmount === undefined ? {} : { totalAmount }),
  }
  if (end <= 0) {
    // Nothing has started: say so instead of counting down to a made-up moment.
    return { ...base, resetsAt: 0, startedAt: 0, windowMs: 0, resetUnknown: true, startsOnUse: true }
  }
  return {
    ...base,
    // start 0 with an end means "counts from first use": the expiry is real,
    // the opening instant simply does not exist yet.
    ...(start <= 0 ? { startsOnUse: true } : {}),
    resetsAt: end,
    startedAt: start > 0 ? start : 0,
    windowMs: start > 0 && end > start ? end - start : 0,
  }
}

/**
 * How long a FAILED reading is reused.
 *
 * The quota endpoint is consulted before every chat turn, and a failure used to
 * be forgotten immediately — so an outage cost every single turn another round
 * trip that was going to fail the same way, on the request's critical path. The
 * window is short enough that a recovery is invisible (a turn later) and long
 * enough to stop that fan-out.
 */
const QUOTA_FAILURE_TTL_MS = 30_000

/**
 * Remember a failed reading, and return it.
 *
 * One helper because all three failure exits (no credentials, HTTP error,
 * thrown) must go through it: a failure that skips the memo is exactly the bug
 * this exists to prevent.
 */
function rememberFailure(quota: DoubaoQuota, generation: number, cache: QuotaCache): DoubaoQuota {
  // A read that started before a switch must not publish the old account's
  // answer; it still returns to its caller, it just does not become the cache.
  if (generation === cache.generation) {
    cache.cachedFailure = quota
    cache.cachedFailureAt = Date.now()
  }
  return quota
}

/**
 * Read the account's current quota.
 *
 * Never throws: an unreachable endpoint yields a `DoubaoQuota` carrying an
 * `error`, because a quota panel failure must not take down a chat request.
 */
export interface RawQuotaData {
  window_limit_section?: {
    usage_exhausted?: boolean
    window_limit_groups?: Array<{ feature_group_name?: string; window_limits?: RawWindowLimit[] }>
  }
  enterprise_window_limit_section?: {
    usage_exhausted?: boolean
    window_limit_groups?: Array<{ feature_group_name?: string; window_limits?: RawWindowLimit[] }>
  }
  incentive_quota_section?: {
    usage_exhausted?: boolean
    window_limit_groups?: Array<{ feature_group_name?: string; window_limits?: RawWindowLimit[] }>
  }
  current_subscription?: { display?: { short_name?: string; product_name?: string } }
  member_info?: { hasActiveSubscription?: boolean }
}

/**
 * Only report the account as exhausted when all active quota entitlements say
 * so: an exhausted promotional bonus must not block turns while the main
 * window still has headroom.
 */
export function evaluateQuotaExhausted(data: RawQuotaData | undefined): boolean {
  const hasActiveGroups = (section?: {
    window_limit_groups?: Array<{ window_limits?: RawWindowLimit[] }>
  }): boolean => Boolean(section?.window_limit_groups?.some((g) => (g.window_limits?.length ?? 0) > 0))

  const windowExhausted = data?.window_limit_section?.usage_exhausted
  const enterpriseExhausted = data?.enterprise_window_limit_section?.usage_exhausted
  const incentiveExhausted = data?.incentive_quota_section?.usage_exhausted

  const activeFlags: boolean[] = []
  if (typeof windowExhausted === 'boolean') activeFlags.push(windowExhausted)
  if (typeof enterpriseExhausted === 'boolean' && hasActiveGroups(data?.enterprise_window_limit_section)) {
    activeFlags.push(enterpriseExhausted)
  }
  if (typeof incentiveExhausted === 'boolean' && hasActiveGroups(data?.incentive_quota_section)) {
    activeFlags.push(incentiveExhausted)
  }
  const fallbackFlags = [windowExhausted, enterpriseExhausted, incentiveExhausted].filter(
    (flag): flag is boolean => typeof flag === 'boolean',
  )
  const flags = activeFlags.length > 0 ? activeFlags : fallbackFlags
  return flags.length > 0 && flags.every(Boolean)
}

function combineSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  const anyFn = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  return typeof anyFn === 'function' ? anyFn([a, b]) : a
}

export async function fetchQuota(
  options: { force?: boolean; credentials?: DoubaoCredentials; signal?: AbortSignal; accountId?: string } = {},
): Promise<DoubaoQuota> {
  const now = Date.now()
  // An explicit credential set with NO account id means "do not touch the
  // shared cache": the caller is probing an identity the process is not
  // currently running on. With an account id the caller is asking about a
  // registry row whose cache is exactly what should be reused.
  const cacheKey = options.accountId ?? activeAccountId() ?? 'active'
  const cache = quotaCache(cacheKey)
  const useCache = options.accountId !== undefined || options.credentials === undefined
  if (useCache && !options.force && cache.cached && now - cache.cached.fetchedAt < QUOTA_TTL_MS) {
    return cache.cached
  }
  if (useCache && !options.force && cache.cachedFailure !== undefined && now - cache.cachedFailureAt < QUOTA_FAILURE_TTL_MS) {
    return cache.cachedFailure
  }
  // Single-flight. The cache is only written once a response LANDS, so the
  // first second of a burst (several sessions starting together, or the card
  // refreshing while a turn begins) used to be one request per caller to the
  // same endpoint. Coalescing them is free: the answer is identical for every
  // caller inside QUOTA_TTL_MS anyway.
  //
  // Only a cache-backed read may join: a caller that brought its own credentials
  // or its own signal is asking a different question, and sharing an answer —
  // or someone else's abort — would be wrong.
  const shareable = useCache && options.signal === undefined
  if (shareable && cache.inFlight !== undefined) return cache.inFlight
  const generation = cache.generation
  const run = requestQuota(now, generation, options, cache)
  if (!shareable) return await run
  cache.inFlight = run
  try {
    return await run
  } finally {
    if (cache.inFlight === run) cache.inFlight = undefined
  }
}

/**
 * The memoised reading, if one is still valid — no request, no promise, no timer.
 *
 * `fetchQuota()` is cheap on a cache hit but not free: it allocates a promise
 * and, via the shim's `quotaGate`, a watchdog timer per call. The request path
 * asks on EVERY chat turn, and the answer is almost always "here is the reading
 * you cached a minute ago". This exposes that answer directly so the hot path
 * can skip the machinery entirely; `undefined` means "would have to go to the
 * network", which is the only case where the gate's budget is relevant.
 */
export function peekQuota(now = Date.now(), accountId?: string): DoubaoQuota | undefined {
  const cache = quotaCache(accountId ?? activeAccountId() ?? 'active')
  if (cache.cached !== undefined && now - cache.cached.fetchedAt < QUOTA_TTL_MS) return cache.cached
  if (cache.cachedFailure !== undefined && now - cache.cachedFailureAt < QUOTA_FAILURE_TTL_MS) return cache.cachedFailure
  return undefined
}

/** One uncached read. Never throws; every exit path returns a memoised failure. */
async function requestQuota(
  now: number,
  generation: number,
  options: { credentials?: DoubaoCredentials; signal?: AbortSignal },
  cache: QuotaCache,
): Promise<DoubaoQuota> {
  // doubao-gw mode: quota comes from the gateway (/v1/quota proxies the raw upstream payload),
  // so the existing window parser below runs unchanged and no plugin browser login is needed.
  const viaGateway = gatewayEnabled()
  const credentials = viaGateway ? undefined : (options.credentials ?? loadDoubaoCredentials())
  if (!viaGateway && credentials !== undefined && !credentials.ok) {
    return rememberFailure({
      exhausted: false,
      windows: [],
      fetchedAt: now,
      error: credentials.reason ?? '还没有浏览器登录态。请在豆包卡片里点「重新登录」扫码一次。',
    }, generation, cache)
  }

  try {
    // Without this a stalled endpoint holds the turn open until the OS gives
    // up on the socket — the quota read sits on the critical path of EVERY
    // chat request, so its worst case is the request's worst case. The caller's
    // own signal (a client that went away) composes with it.
    const timeoutSignal = typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(QUOTA_REQUEST_TIMEOUT_MS)
      : undefined
    const signal = combineSignals(options.signal, timeoutSignal)
    let response: Response
    if (viaGateway) {
      const cfg = gatewayConfig()
      response = await fetch(`${cfg.url}/v1/quota`, {
        method: 'GET',
        headers: { authorization: `Bearer ${cfg.apiKey}` },
        ...(signal === undefined ? {} : { signal }),
      })
    } else {
      const direct = credentials as DoubaoCredentials
      response = await fetch(buildQueryUrl(QUOTA_ENDPOINT, direct.pairs.get('msToken')), {
        method: 'POST',
        headers: buildHeaders(direct, { 'content-type': 'application/json' }),
        body: JSON.stringify({ product_line: 'membership' }),
        ...(signal === undefined ? {} : { signal }),
      })
    }
    if (!response.ok) {
      const error = response.status === 401 || response.status === 403
        ? `HTTP ${response.status} (session rejected)`
        : `HTTP ${response.status}`
      return rememberFailure({ exhausted: false, windows: [], fetchedAt: now, error }, generation, cache)
    }
    // The endpoint answers 200 with a business code for the cases that matter
    // (a rotated session, a risk-control challenge), so the body is checked
    // before it is trusted.
    const payload = (await response.json()) as {
      code?: unknown
      msg?: unknown
      message?: unknown
      data?: RawQuotaData | null
    }
    if (typeof payload.code === 'number' && payload.code !== 0) {
      const msg = typeof payload.msg === 'string' && payload.msg !== ''
        ? payload.msg
        : typeof payload.message === 'string'
          ? payload.message
          : ''
      const error = payload.code === 710012001
        ? `Doubao session rejected (710012001)${msg ? `: ${msg}` : ''}`
        : payload.code === 710022004
          ? `Doubao risk challenge (710022004)${msg ? `: ${msg}` : ''}`
          : `Doubao quota error ${payload.code}${msg ? `: ${msg}` : ''}`
      return rememberFailure({ exhausted: false, windows: [], fetchedAt: now, error }, generation, cache)
    }
    if (payload.data === undefined || payload.data === null || typeof payload.data !== 'object') {
      return rememberFailure({ exhausted: false, windows: [], fetchedAt: now, error: 'Doubao quota response missing data' }, generation, cache)
    }

    // Two sections, one list: the regular windows and the promotional grants
    // that Doubao shows above them ("活动赠送额度"). Reading only the first
    // section hid the grant that was actually being consumed.
    const sections = [
      payload.data.window_limit_section,
      payload.data.incentive_quota_section,
    ]
    const windows: QuotaWindow[] = []
    for (const section of sections) {
      for (const group of section?.window_limit_groups ?? []) {
        for (const limit of group.window_limits ?? []) {
          const normalized = normalizeWindow(limit, group.feature_group_name)
          if (normalized) windows.push(normalized)
        }
      }
    }

    const quota: DoubaoQuota = {
      exhausted: evaluateQuotaExhausted(payload.data),
      windows,
      fetchedAt: now,
    }
    const plan = payload.data.current_subscription?.display?.short_name
    if (plan) quota.plan = plan
    if (payload.data.member_info?.hasActiveSubscription !== undefined) {
      quota.planActive = payload.data.member_info.hasActiveSubscription
    }

    if (generation === cache.generation) {
      cache.cached = quota
      cache.cachedFailure = undefined
    }
    return quota
  } catch (error) {
    // The timeout surfaces as `TimeoutError` (or `AbortError` on older lines);
    // its default text names none of this, so say what actually happened.
    const name = (error as Error)?.name
    const message = name === 'TimeoutError' || name === 'AbortError'
      ? `豆包额度接口 ${Math.round(QUOTA_REQUEST_TIMEOUT_MS / 1000)} 秒未响应`
      : (error as Error).message
    return rememberFailure({ exhausted: false, windows: [], fetchedAt: now, error: message }, generation, cache)
  }
}

/**
 * One account's cache slot.
 *
 * The plugin used to have exactly one account, so these were module globals.
 * The account registry made that wrong in the worst possible way: switching to
 * an account that HAD quota could be answered from the previous account's
 * "exhausted" memo for five minutes. Keying the slot by account fixes the
 * reading and keeps the single-flight guarantees per account.
 */
interface QuotaCache {
  cached?: DoubaoQuota | undefined
  cachedFailure?: DoubaoQuota | undefined
  cachedFailureAt: number
  inFlight?: Promise<DoubaoQuota> | undefined
  generation: number
}

const quotaCaches = new Map<string, QuotaCache>()

function quotaCache(key: string): QuotaCache {
  let cache = quotaCaches.get(key)
  if (cache === undefined) {
    cache = { cachedFailureAt: 0, generation: 0 }
    quotaCaches.set(key, cache)
  }
  return cache
}

/** Drop one account's reading, or every account's when `accountId` is omitted. */
export function invalidateQuotaCache(accountId?: string): void {
  const keys = accountId === undefined ? [...quotaCaches.keys()] : [accountId]
  for (const key of keys) {
    const cache = quotaCaches.get(key)
    if (cache === undefined) continue
    // Bump BEFORE dropping so a read already on the wire cannot publish into
    // the fresh slot the next caller creates.
    cache.generation += 1
    cache.inFlight = undefined
    cache.cached = undefined
    cache.cachedFailure = undefined
    cache.cachedFailureAt = 0
    quotaCaches.delete(key)
  }
}

/** Convenience lookup for a specific window. */
/**
 * The amount string for one window: `449/9,000` when the server reports raw
 * amounts, otherwise the percentage. Shared by the card-adjacent CLI checks so
 * the two never disagree on which of the two shapes wins.
 */
export function quotaAmounts(window: QuotaWindow, separator = '/'): string {
  return window.usedAmount !== undefined && window.totalAmount !== undefined
    ? `${window.usedAmount}${separator}${window.totalAmount}`
    : `${window.usedPercent}%`
}

/**
 * The reset half of a quota line: the phrase is the same everywhere, so it is
 * built once here rather than copied into each CLI.
 */
export function quotaResetPhrase(window: QuotaWindow): string {
  if (window.resetUnknown === true) {
    return window.startsOnUse === true ? 'starts counting on first use' : 'reset time unknown'
  }
  return `${formatDuration(millisUntilReset(window))} to reset`
}

export function findWindow(quota: DoubaoQuota, type: QuotaWindowType): QuotaWindow | undefined {
  return quota.windows.find((window) => window.type === type)
}

/**
 * How many credits are LEFT across every window that reports amounts.
 *
 * The Doubao panel leads with one 「可用额度」 figure: the package balance
 * plus the activity grant. They are disjoint entitlements, so the total is
 * their sum. A window that reports only a percentage contributes nothing
 * rather than a guess — a made-up number next to real credits is worse than
 * a partial total — and null is returned when no window reports amounts.
 */
export function remainingTotal(quota: DoubaoQuota): number | null {
  let total = 0
  let saw = false
  for (const window of quota.windows) {
    if (window.usedAmount === undefined || window.totalAmount === undefined) continue
    total += Math.max(0, window.totalAmount - window.usedAmount)
    saw = true
  }
  return saw ? total : null
}

/**
 * Milliseconds until a window resets, clamped at zero.
 * Drives the countdown the user asked for.
 */
export function millisUntilReset(window: QuotaWindow, now = Date.now()): number {
  if (window.resetUnknown === true) return 0
  return Math.max(0, window.resetsAt - now)
}

/** Human-readable duration, e.g. `4h 12m`. */
export function formatDuration(ms: number): string {
  const total = Math.floor(ms / 1000)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const parts: string[] = []
  if (days) parts.push(`${days}d`)
  if (hours) parts.push(`${hours}h`)
  if (minutes) parts.push(`${minutes}m`)
  if (!days && !hours && seconds) parts.push(`${seconds}s`)
  return parts.join(' ') || '0s'
}
