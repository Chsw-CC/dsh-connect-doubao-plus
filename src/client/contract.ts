/**
 * Shared contract between the host routes and the browser card.
 *
 * The types here are a MIRROR of what `src/doubao-status.ts` actually sends.
 * They are duplicated rather than imported so the browser bundle never pulls in
 * a Node module (`node:http`, the cookie jar) — importing the real route file
 * from client code would drag DPAPI and the filesystem into the renderer.
 *
 * SECURITY: this is a NUMBER view. No cookie, no token, no account id, no email
 * or phone ever crosses this boundary, and the card renders nothing else.
 *
 * @module dsh-connect-doubao-plus/client-contract
 */

/** Route the card reads, relative to the Harness web server origin. */
export const DOUBAO_QUOTA_PATH = '/plugins/dsh-connect-doubao-plus/quota'

/** Daily check-in: GET reads the panel, POST claims today's grant. */
export const DOUBAO_CHECKIN_PATH = '/plugins/dsh-connect-doubao-plus/checkin'

/** What the check-in call can report. Mirrors the host's own union exactly. */
export type DoubaoCheckinOutcome = 'claimed' | 'already' | 'needs_login' | 'no_task' | 'pending' | 'failed'

/**
 * The check-in payload `GET|POST {DOUBAO_CHECKIN_PATH}` returns.
 *
 * SECURITY: counts, instants and an enum. No cookie, no token, no account id --
 * the card renders a streak and a button, which needs nothing else.
 */
export interface DoubaoCheckinView {
  ok: boolean
  outcome: DoubaoCheckinOutcome
  /** Consecutive days claimed, as the panel reports them. */
  continuousDays: number | null
  checkedInToday: boolean | null
  rewardAmount: number | null
  rewardType: string | null
  totalAmount: number | null
  /** Beijing day this reading describes, `YYYY-MM-DD`. */
  day: string
  fetchedAt: number
  error: string | null
}

/** One consumption window as the card consumes it. */
export interface DoubaoQuotaWindowView {
  /** Percent of this window already consumed, 0-100. */
  usedPercent: number
  /** Percent still available, 0-100. */
  remainingPercent: number
  /** Epoch ms when this window resets. Null when the server sent no instant. */
  resetsAt: number | null
  /** Epoch ms until reset, as computed host-side. Null when unknown. */
  resetsInMs: number | null
  /** Server-provided group name, e.g. 「活动赠送额度」. */
  label: string | null
  /** True when the window only starts counting on first use. */
  startsOnUse: boolean
  /** Raw amounts, when the plan reports them instead of a percentage. */
  usedAmount: number | null
  totalAmount: number | null
}

/** The quota payload `GET|POST {DOUBAO_QUOTA_PATH}` returns. */
export interface DoubaoQuotaView {
  ok: boolean
  /** Where the Doubao profile was found. A path, never a credential. */
  profile: string
  /** Subscription name, e.g. 「标准套餐」. */
  plan: string | null
  /** True when Doubao reports all entitlements consumed. */
  exhausted: boolean
  windows: {
    monthly: DoubaoQuotaWindowView | null
    /** Promotional grants ("活动赠送额度"); usually zero or one. */
    incentive: DoubaoQuotaWindowView[]
  }
  /** Remaining credits summed over every window that reports amounts. */
  available: number | null
  /** Epoch ms when this reading was taken. */
  fetchedAt: number
  /** Host-side failure text, or null. */
  error: string | null
}

/**
 * How the card should explain the current state.
 *
 * `signed_out` and `unreadable` are deliberately DIFFERENT: the first is a fix
 * the user performs in the Doubao app, the second is a local failure this plugin
 * cannot diagnose further — collapsing them into one "not signed in" message
 * sends the user to re-login when re-login cannot possibly help.
 */
export type DoubaoAccountState =
  /** Initial quota read is still in flight. */
  | 'loading'
  /** Quota read cleanly. */
  | 'ok'
  /** Doubao holds no usable session cookie. Re-login in the app fixes this. */
  | 'signed_out'
  /** Credentials exist but could not be read (DPAPI / profile missing). */
  | 'unreadable'
  /** Upstream refused the session as dead. Re-login fixes this. */
  | 'session_dead'
  /** Risk-control slider. Only the Doubao app can clear it. */
  | 'risk_challenge'
  /** Quota fully consumed; the window must reset. */
  | 'exhausted'
  /** Network/timeout reaching Doubao. */
  | 'network'

export interface ClassifyQuotaOptions {
  loading?: boolean | undefined
  auth?: DoubaoAuthView | undefined
  routeError?: string | null | undefined
}

/**
 * Classify the payload into one account state.
 *
 * Classification is done from the HOST's error text plus the view's own shape,
 * because the host is the only side that can see the upstream error class. The
 * text is matched loosely on purpose: the host owns the wording, this side owns
 * the presentation, and a wording change must degrade to `network` rather than
 * crash the card.
 */
export function classifyQuotaView(
  view: DoubaoQuotaView | undefined,
  options?: ClassifyQuotaOptions,
): DoubaoAccountState {
  if (view === undefined) {
    if (options?.loading === true) return 'loading'
    if (options?.auth?.signedIn === false) {
      const detail = options.auth.detail ?? ''
      if (/dpapi|decrypt|无法解密|无法读取|格式损坏/i.test(detail)) return 'unreadable'
      return 'signed_out'
    }
    if (options?.routeError !== undefined && options.routeError !== null && options.routeError !== '') {
      return 'network'
    }
    return 'unreadable'
  }
  if (view.ok) return view.exhausted ? 'exhausted' : 'ok'
  const text = (view.error ?? '').toLowerCase()
  // A missing profile or a failed decrypt is a LOCAL read failure, not a
  // sign-out: re-logging into the app changes nothing.
  if (/dpapi|decrypt|unprotect|password data|encrypted_key|local state|无法解密|无法读取|格式损坏/i.test(text)) return 'unreadable'
  // 401 only. A 403 is the WAF refusing THIS request (usually a slider
  // verdict), not the login expiring, so it must reach the risk branch below
  // instead of telling the user to sign in again — the same conflation the
  // upstream classifier had, and the reason a risk block used to look like a
  // dead session in the card while the credential was still perfectly good.
  // Kept ahead of the English `sign in` pattern below, which "session rejected"
  // would otherwise trip on its own wording.
  if (/710012001|session_dead|session rejected|http 401/i.test(text)) return 'session_dead'
  if (/http 403|risk.?control|waf/i.test(text)) return 'risk_challenge'
  // The host's own "no browser session yet" text is Chinese, and so are the
  // upstream hints, so both languages are matched: a session problem misread as
  // a network problem sends the user to check their Wi-Fi instead of scanning.
  if (/session cookie|sign in|login|还没有浏览器登录态|credentials unavailable|登录态|重新登录/i.test(text)) return 'signed_out'
  if (/710022004|risk|slider|captcha|rate.?limit|风控|滑块/i.test(text)) return 'risk_challenge'
  return 'network'
}

/** Milliseconds → a compact 「3 小时 12 分」 style countdown. */
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const totalMinutes = Math.floor(ms / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m`
  return '<1m'
}

/**
 * One catalog entry for the checklist.
 *
 * `id` IS the `model_item_key` the host puts on the wire, so ticking an entry
 * genuinely selects that model — unlike earlier revisions of this contract,
 * which claimed Doubao routed on content and exposed an `upstreamRouted` flag.
 * That claim was wrong and the flag is gone.
 *
 * `reasoningLevels[].verified` is carried through from the host so a future
 * level the server adds can be surfaced as provisional; all three levels this
 * plugin currently ships are verified against the live client.
 */
export interface DoubaoReasoningLevelEntry {
  id: string
  name: string
  /** Doubao's ordinal; sent as `reasoning_effort` and `need_deep_think - 10000`. */
  level: number
  /** True when the value was observed on a real request. */
  verified: boolean
}

/**
 * A billing-multiplier or campaign tag, verbatim from the client menu.
 *
 * DISPLAY ONLY: the plugin has no billing relationship and cannot verify what
 * the server charges. Showing the client's own claim, attributed, is honest;
 * computing or rounding it would not be.
 */
export interface DoubaoRateTag {
  text: string
  kind: 'ratio' | 'promo'
}

export interface DoubaoModelEntry {
  /** The real `model_item_key`, verbatim. */
  id: string
  name: string
  /** Status badge from the desktop app ("0921 新版", "即将下线"), else null. */
  badge: string | null
  /** Billing-multiplier / campaign tag from the client menu, else null. */
  rate: DoubaoRateTag | null
  reasoningLevels: DoubaoReasoningLevelEntry[]
}

/** The catalog payload the checklist reads. */
export interface DoubaoCatalogView {
  ok: boolean
  models: DoubaoModelEntry[]
  error: string | null
}

/** Host-side route serving the catalog for the checklist. */
export const DOUBAO_CATALOG_PATH = '/plugins/dsh-connect-doubao-plus/catalog'

/**
 * The Host-side settings WRITE route.
 *
 * The card cannot persist through its injected `settingsScope`: on this host
 * line `set()` resolves successfully and stores nothing (see
 * `DoubaoQuotaCard.persistField`). This endpoint does the write in the Host
 * process with `settings.mutate` — the path `dsh-connect-workbuddy` and
 * `dsh-connect-trae` also use.
 */
export const DOUBAO_SAVE_PATH = '/plugins/dsh-connect-doubao-plus/__save'

/** Settings field holding the ticked entry ids. */
export const DOUBAO_ENABLED_MODELS_FIELD = 'enabledModelIds'

/** Settings field holding the daily check-in scheduler switch. */
export const DOUBAO_AUTO_CHECKIN_FIELD = 'autoCheckin'

/** Read the check-in switch out of a settings snapshot; absent means OFF. */
export function autoCheckinOf(configured: unknown): boolean {
  return (configured as { autoCheckin?: unknown } | undefined)?.autoCheckin === true
}

/**
 * Read the ticked ids out of a settings snapshot.
 *
 * A snapshot that has never been saved carries `undefined`, which means "never
 * configured" — NOT "nothing ticked". The caller seeds the draft from the
 * catalog in that case so a first-time user sees a usable, fully-ticked list
 * rather than an empty one they might mistake for a bug.
 */
export function enabledModelIdsOf(configured: unknown): string[] | undefined {
  const value = (configured as { enabledModelIds?: unknown } | undefined)?.enabledModelIds
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/** Settings field holding the tool-emulation switch. */
export const DOUBAO_TOOL_EMULATION_FIELD = 'toolEmulation'

/**
 * Read the tool-emulation switch out of a settings snapshot.
 *
 * `undefined` (never saved) means OFF — the emulation is opt-in, so an
 * unconfigured install must not silently start letting the model touch files.
 */
export function toolEmulationOf(configured: unknown): boolean {
  const value = (configured as { toolEmulation?: unknown } | undefined)?.toolEmulation
  return value === true
}

/** Clamp a percentage into the 0-100 range the bars render. */
export function clampPercent(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/* ------------------------------------------------------------------ *
 * Session
 * ------------------------------------------------------------------ */

/** Host route that reports the session and runs a browser sign-in on POST. */
export const DOUBAO_AUTH_PATH = '/plugins/dsh-connect-doubao-plus/auth'

/**
 * Payload `GET|POST {DOUBAO_AUTH_PATH}` returns. Counts and instants only.
 *
 * No `mode`: the plugin has exactly one way in (a browser QR scan), so the card
 * has nothing to choose between and no field to branch on.
 */
export interface DoubaoAuthView {
  ok: boolean
  signedIn: boolean
  /** Epoch ms of the server-side session expiry, or null when unknown. */
  expiresAt: number | null
  daysLeft: number | null
  detail: string | null
  /** Present on the pool's 「扫码登录新账号」 response (POST action "add-account"). */
  added?: {
    ok: boolean
    id: string | null
    label: string | null
    created: boolean
    error?: string
  }
}

/* ------------------------------------------------------------------ *
 * Doubao CLI (ACP dependency): install / status / QR-scan login
 * ------------------------------------------------------------------ */

/** Host route for CLI install, status, and the QR-scan login. */
export const DOUBAO_CLI_PATH = '/plugins/dsh-connect-doubao-plus/cli'

/** {@link DOUBAO_CLI_PATH} GET payload. No cookie, no token — status only. */
export interface DoubaoCliStatusView {
  ok: boolean
  installed: boolean
  version: string | null
  loggedIn: boolean
  userId: string | null
  detail: string | null
}

/** Install progress (the package is 200 MB+, so it runs in the background). */
export interface DoubaoCliInstallView {
  ok: boolean
  state: 'idle' | 'installing' | 'done' | 'error'
  log: string
  installed: boolean
  version: string | null
  error: string | null
}

/** QR-scan login state. `qrImageBase64` is a one-time scan token, not a credential. */
export interface DoubaoCliLoginView {
  ok: boolean
  alreadyLoggedIn: boolean
  qrImageBase64: string | null
  loggedIn: boolean
  detail: string | null
}

/** Combined GET payload from {@link DOUBAO_CLI_PATH}. */
export interface DoubaoCliView {
  status: DoubaoCliStatusView
  install: DoubaoCliInstallView
}

/* ------------------------------------------------------------------ *
 * Image endpoint (OpenAI-shaped 文生图)
 * ------------------------------------------------------------------ */

/** Host route reporting where the plugin's images endpoint actually landed. */
export const DOUBAO_IMAGEGEN_PATH = '/plugins/dsh-connect-doubao-plus/imagegen'

/** Image setup status. The API key is returned only by the explicit copy action. */
export interface DoubaoImagegenView {
  ok: boolean
  enabled: boolean
  origin: string | null
  path: string
  baseUrl: string | null
  model: string
  port: number
  restartRequired: boolean
  keyAvailable: boolean
}

/* ------------------------------------------------------------------ *
 * Session & token stats
 * ------------------------------------------------------------------ */

/** Host route serving runtime session & token usage statistics. */
export const DOUBAO_STATS_PATH = '/plugins/dsh-connect-doubao-plus/stats'

export interface DoubaoContextWindowUsageView {
  systemPrompt: number
  messages: number
  skills: number
  tools: number
  totalWindowSize: number
  totalUsed: number
}

export interface DoubaoModelStatsView {
  model: string
  requests: number
  succeeded: number
  failed: number
  promptTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
}

export interface DoubaoSessionStatsEntryView {
  sessionKey: string
  lastModel: string
  turns: number
  continuations: number
  promptTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
  lastTtftMs: number | null
  lastTps: number | null
  lastActiveAt: number
}

export interface DoubaoLastTurnStatsView {
  at: number
  model: string
  stream: boolean
  continuation: boolean
  promptTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
  ttftMs: number | null
  durationMs: number
  decodeMs: number
  tps: number | null
  upstreamContextWindow: DoubaoContextWindowUsageView | null
  upstreamFirstPacketMs: number | null
  upstreamAckMs: number | null
}

export interface DoubaoStatsView {
  ok: boolean
  startedAt: number
  updatedAt: number
  activeConversations: number
  totals: {
    requests: number
    succeeded: number
    failed: number
    continuations: number
    promptTokens: number
    uncachedInputTokens: number
    cachedInputTokens: number
    completionTokens: number
    reasoningTokens: number
    totalTokens: number
    cacheHitRate: number | null
    avgTtftMs: number | null
    avgTps: number | null
    totalDurationMs: number
    decodeMs: number
    decodeTokens: number
  }
  byModel: DoubaoModelStatsView[]
  sessions: DoubaoSessionStatsEntryView[]
  lastTurn: DoubaoLastTurnStatsView | null
}

/** Format large token totals compactly for the card UI. */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`
  return Math.round(value).toLocaleString('en-US')
}
/* ------------------------------------------------------------------ *
 * Accounts
 * ------------------------------------------------------------------ */

/** Account registry route: GET lists, POST mutates. */
export const DOUBAO_ACCOUNTS_PATH = '/plugins/dsh-connect-doubao-plus/accounts'

export type DoubaoAccountSource = 'browser' | 'import' | 'legacy'

export interface DoubaoAccountView {
  id: string
  label: string
  nickname: string | null
  userId: string | null
  createdAt: number
  source: DoubaoAccountSource
  active: boolean
  inPool: boolean
  signedIn: boolean
  /** Cached quota only. `null` means "not read yet", not zero. */
  quota: {
    available: number | null
    exhausted: boolean
    plan: string | null
    error: string | null
    fetchedAt: number
  } | null
}

export interface DoubaoAccountsView {
  ok: boolean
  accounts: DoubaoAccountView[]
  activeAccountId: string | null
  autoSwitch: boolean
  poolIds: string[]
  error: string | null
}

export interface DoubaoImportResult {
  ok: boolean
  added: number
  updated: number
  failed: Array<{ label: string; reason: string }>
  error?: string
}

/* ------------------------------------------------------------------ *
 * Activity
 * ------------------------------------------------------------------ */

/** Activity route: GET lists, POST clears. */
export const DOUBAO_ACTIVITY_PATH = '/plugins/dsh-connect-doubao-plus/activity'

export type DoubaoActivityCategory = 'account' | 'checkin' | 'quota' | 'model' | 'connection'
export type DoubaoActivityOutcome = 'success' | 'error' | 'partial' | 'info'

export interface DoubaoActivityView {
  id: string
  time: number
  category: DoubaoActivityCategory
  outcome: DoubaoActivityOutcome
  source: 'manual' | 'auto'
  title: string
  detail?: string
  accountId?: string
  accountLabel?: string
  errorCode?: string
  suggestion?: string
  durationMs?: number
}

/* ------------------------------------------------------------------ *
 * About
 * ------------------------------------------------------------------ */

/** The QQ group QR image served by the plugin, for the About tab. */
export const DOUBAO_QQ_GROUP_IMAGE_PATH = '/plugins/dsh-connect-doubao-plus/qq-group.png'

/**
 * The QQ group number printed beside the QR code.
 *
 * Kept in the contract rather than read from the route: the number is the
 * fallback when the image cannot load, so it must never depend on that request
 * succeeding.
 */
export const DOUBAO_QQ_GROUP_NUMBER = '1109770369'

/**
 * The group's invitation link.
 *
 * The `qm.qq.com/q/<group number>` form is NOT a valid invite URL — it answers
 * 404 — so this opaque code from QQ's own "share group" action is the only
 * clickable entry. Verified reachable (HTTP 200) on 2026-12-17; the group number
 * stays the fallback because a link can be revoked while the group still exists.
 */
export const DOUBAO_QQ_GROUP_URL = 'https://qm.qq.com/q/BIzP9pJOwM'

/** Repository links the About tab offers. */
export const DOUBAO_REPO_URL = 'https://github.com/Chsw-CC/dsh-connect-doubao-plus'
export const DOUBAO_REPO_STAR_URL = 'https://github.com/Chsw-CC/dsh-connect-doubao-plus'
export const DOUBAO_REPO_ISSUES_URL = 'https://github.com/Chsw-CC/dsh-connect-doubao-plus/issues'

/* ------------------------------------------------------------------ *
 * Desktop bridge
 * ------------------------------------------------------------------ */

/** Desktop-bridge switch: GET reports state, POST flips it. */
export const DOUBAO_DESKTOP_PATH = '/plugins/dsh-connect-doubao-plus/desktop'

export interface DoubaoDesktopView {
  ok: boolean
  enabled: boolean
  available: boolean
  appPath: string | null
  /** Set when an environment variable overrides the file. */
  envOverride: 'on' | 'off' | null
}
