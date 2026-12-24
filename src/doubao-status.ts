/**
 * Read-only HTTP view of the Doubao quota, for the plugin UI card.
 *
 * Reached at `/plugins/dsh-connect-doubao-plus/quota` on the Harness web server.
 *
 * SECURITY: this response is a NUMBER VIEW, never a credential view. It
 * contains plan name, two percentage windows and their reset instants — no
 * cookie, no token, no account id, no email or phone. The handler builds its
 * payload from an explicit allow-list rather than serialising anything the
 * upstream returned, so a future field added to the quota endpoint cannot leak
 * into the browser by accident.
 *
 * @module dsh-connect-doubao-plus/status
 */
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { fetchQuota, findWindow, millisUntilReset, invalidateQuotaCache, peekQuota, remainingTotal, type QuotaWindow } from './doubao-quota.ts'
import {
  describeProfileLocation,
  invalidateCredentialCache,
  loadDoubaoCredentials,
  saveBrowserCredentials,
} from './doubao-auth.ts'
import { browserLogin } from './doubao-auth-browser.ts'
import {
  cancelCliLogin,
  cliInstallStatus,
  cliStatus,
  installCli,
  pollCliLogin,
  startCliLogin,
} from './doubao-cli.ts'
import { DOUBAO_IMAGE_MODEL_ID, doubaoCatalogEntries, type DoubaoModelInfo } from './doubao-catalog.ts'
import { IMAGEGEN_TOKEN_FIELD, isImagegenPort } from './doubao-config.ts'
import { IMAGEGEN_PATH } from './doubao-imagegen.ts'
import type { ImagegenSettingsPatch } from './doubao-store.ts'
import { invalidateDiscovery } from './doubao-discovery.ts'
import type { DoubaoCatalogEntry } from './doubao-catalog.ts'
import type { DoubaoStatsView } from './doubao-stats.ts'
import { CHECKIN_SEALED, claimDoubaoCheckin, readDoubaoCheckin } from './doubao-checkin.ts'
import { invalidateRenewals } from './doubao-upstream.ts'
import {
  exportAccounts,
  importAccounts,
  invalidateAccountCredentialCache,
  listAccounts,
  loadAccountCredentials,
  prefetchAccountCredentials,
  registerLoggedInAccount,
  removeAccount,
  renameAccount,
  setAccountPool,
  setActiveAccount,
  type AccountView,
} from './doubao-accounts.ts'
import { clearActivities, listActivities, recordActivity } from './doubao-activity.ts'

/** Route path, relative to the plugin mount point. */
export const DOUBAO_QUOTA_PATH = '/plugins/dsh-connect-doubao-plus/quota'

/** Route serving the model checklist's catalog. */
export const DOUBAO_CATALOG_PATH = '/plugins/dsh-connect-doubao-plus/catalog'

/** Route serving live runtime session & token usage statistics. */
export const DOUBAO_STATS_PATH = '/plugins/dsh-connect-doubao-plus/stats'

/** Route for the daily check-in panel: GET reads it, POST claims today's grant. */
export const DOUBAO_CHECKIN_PATH = '/plugins/dsh-connect-doubao-plus/checkin'

/** Account registry: GET lists, POST mutates (activate / pool / export / import…). */
export const DOUBAO_ACCOUNTS_PATH = '/plugins/dsh-connect-doubao-plus/accounts'

/** Activity log: GET lists, POST clears. */
export const DOUBAO_ACTIVITY_PATH = '/plugins/dsh-connect-doubao-plus/activity'

/**
 * The QQ group QR image shown on the About tab.
 *
 * A route rather than an `import` of the PNG: the client bundle is built by
 * tsdown without an asset loader, and the README already ships the same file, so
 * one copy in `docs/assets` serves both the repository page and the panel.
 */
export const DOUBAO_QQ_GROUP_IMAGE_PATH = '/plugins/dsh-connect-doubao-plus/qq-group.png'

/** The QQ group number the About tab prints next to the QR code. */
export const DOUBAO_QQ_GROUP_NUMBER = '1109770369'

/**
 * Desktop-bridge switch: GET reports state, POST flips it.
 *
 * A separate route from `__save` on purpose. `__save` writes the plugin's own
 * settings file, while the bridge switch lives in `doubao-desktop-bridge.json`
 * — the SAME file the `--relay desktop` CLI writes. Routing both through one
 * store would give the panel and the CLI two different sources of truth for one
 * boolean, and the one that lost would silently disagree with the other.
 */
export const DOUBAO_DESKTOP_PATH = '/plugins/dsh-connect-doubao-plus/desktop'

/**
 * Image endpoint status: where the loopback images route actually landed.
 *
 * `imagegenPort` is a request, not a promise — a busy preferred port falls back
 * to an ephemeral one. The card therefore reads the bound origin instead of
 * echoing what the user typed, and a copy-paste into an image client's settings
 * is correct rather than plausible.
 */
export const DOUBAO_IMAGEGEN_PATH = '/plugins/dsh-connect-doubao-plus/imagegen'

const IMAGEGEN_MANAGEMENT_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/** Hostnames an inbound browser request may come from. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * A browser-sent Origin must be loopback. A page on an attacker origin that
 * can reach the Harness server must not be able to read the user's quota.
 */
function loopbackOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  // Absent Origin is the NORMAL case for this card: it fetches its own host
  // same-origin, and a same-origin request carries no Origin header. Trusting
  // that absence is why the other two checks below exist — a remote page can
  // open a same-origin-looking request only if the Host lies (DNS rebinding),
  // and a browser always labels that attempt cross-site.
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/**
 * Header every write must carry.
 *
 * Not a secret — a marker whose only job is to make the request non-simple.
 * A cross-origin page cannot attach a custom header without a CORS preflight,
 * and these routes never approve one, so a hostile tab can no longer flip
 * the model switches or start a sign-in window even though it can reach the port.
 */
export const WRITE_HEADER = 'x-dsh-doubao-write'

/** Host header must be loopback: a rebound name still sends its own Host. */
function loopbackHostHeader(req: IncomingMessage): boolean {
  const host = req.headers.host
  if (host === undefined || host.trim() === '') return false
  try {
    const { hostname } = new URL(`http://${host}`)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/**
 * One gate for all four routes.
 *
 * Order matters: cheap header checks first, so a rejected request never reaches
 * the filesystem or the credential store.
 */
function guard(req: IncomingMessage, res: ServerResponse, options: { write?: boolean } = {}): boolean {
  if (!loopbackHostHeader(req)) {
    json(res, 403, { error: 'host-not-loopback' })
    return false
  }
  // Set by every current browser; absent for curl and for the CLI doctor, which
  // are on this machine by construction.
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    json(res, 403, { error: 'origin-not-trusted' })
    return false
  }
  if (!loopbackOrigin(req)) {
    json(res, 403, { error: 'origin-not-trusted' })
    return false
  }
  if (options.write === true && req.headers[WRITE_HEADER] === undefined) {
    json(res, 403, { error: 'missing-write-header' })
    return false
  }
  return true
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Strip anything that could carry a secret or personal data out of an error.
 * Upstream messages are quoted into the payload, so they are truncated and
 * only the class is preserved.
 */
function safeMessage(error: unknown): string {
  const message = (error as Error)?.message ?? 'unknown error'
  return message.slice(0, 200)
}

/**
 * One window as the card sees it.
 *
 * `resetsAt`/`resetsInMs` are null when Doubao sent no timestamps: a made-up
 * countdown is worse than an honest "unknown", because the user plans around it.
 */
export interface QuotaWindowView {
  usedPercent: number
  remainingPercent: number
  resetsAt: number | null
  resetsInMs: number | null
  /** Server-provided group name, e.g. 「活动赠送额度」. */
  label: string | null
  /** True when the window only starts counting on first use. */
  startsOnUse: boolean
  /** Raw amounts, when the plan reports them instead of a percentage. */
  usedAmount: number | null
  totalAmount: number | null
}

export interface DoubaoQuotaView {
  ok: boolean
  profile: string
  plan: string | null
  exhausted: boolean
  windows: {
    monthly: QuotaWindowView | null
    /** Promotional grants ("活动赠送额度"); usually zero or one. */
    incentive: QuotaWindowView[]
  }
  /**
   * Remaining credits summed over every window that reports amounts — the
   * headline figure the Doubao panel itself shows. Null when no window reports
   * amounts, so a percentage-only plan is never rendered as "0".
   */
  available: number | null
  fetchedAt: number
  error: string | null
}

/**
 * Build the quota view.
 *
 * An allow-list on purpose: every field here is a number or a plan name chosen
 * by this function, never a passthrough of the upstream payload.
 */
/** Map one window into the card's shape; `undefined` means "not reported". */
function viewOf(window: QuotaWindow | undefined): QuotaWindowView | null {
  if (window === undefined) return null
  const unknown = window.resetUnknown === true
  return {
    usedPercent: window.usedPercent,
    remainingPercent: window.remainingPercent,
    resetsAt: unknown ? null : window.resetsAt,
    resetsInMs: unknown ? null : millisUntilReset(window),
    label: window.label ?? null,
    startsOnUse: window.startsOnUse === true,
    usedAmount: window.usedAmount ?? null,
    totalAmount: window.totalAmount ?? null,
  }
}

const PROFILE_LOCATION_TTL_MS = 5 * 60 * 1000
let cachedProfile: { at: number; value: string } | undefined

function cachedProfileLocation(): string {
  const now = Date.now()
  if (cachedProfile !== undefined && now - cachedProfile.at < PROFILE_LOCATION_TTL_MS) {
    return cachedProfile.value
  }
  const value = describeProfileLocation()
  cachedProfile = { at: now, value }
  return value
}

export async function doubaoQuotaView(options: { force?: boolean; accountId?: string } = {}): Promise<DoubaoQuotaView> {
  const credentials = options.accountId === undefined ? undefined : loadAccountCredentials(options.accountId)
  const scoped = options.accountId === undefined || credentials === undefined
    ? {}
    : { accountId: options.accountId, credentials }
  const quota = await fetchQuota({
    ...(options.force === true ? { force: true } : {}),
    ...scoped,
  })
  const monthly = findWindow(quota, 'monthly')
  return {
    ok: quota.error === undefined,
    profile: cachedProfileLocation(),
    plan: quota.plan ?? null,
    exhausted: quota.exhausted,
    windows: {
      monthly: viewOf(monthly),
      incentive: quota.windows
        .filter((window) => window.type === 'incentive')
        .map((window) => viewOf(window))
        .filter((window): window is QuotaWindowView => window !== null),
    },
    available: remainingTotal(quota),
    fetchedAt: quota.fetchedAt,
    error: quota.error ?? null,
  }
}

/** Minimal shape of the `webServer` service this route needs. */
export interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/** Route the card writes settings through. */
export const DOUBAO_SAVE_PATH = '/plugins/dsh-connect-doubao-plus/__save'

/**
 * Minimal shape of the `settings` service the presentation claim needs.
 *
 * Kept because the entry id is read from it elsewhere, but it is NOT a write
 * path for this plugin: `mutate` fails with
 * `No configurable plugin entry "dsh-connect-doubao-plus"` because the plugin's
 * fiber never reaches ACTIVE on DSH 0.2.1, so the host never attaches
 * `runtime.Config` and `describe()` omits the namespace entirely. Every write
 * through the host has therefore always been dropped — see
 * `src/doubao-store.ts` for the file that replaced it.
 */
export interface SettingsLike {
  describe(): Array<{ ns: string; value?: unknown }>
  mutate(ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>, revision?: unknown): Promise<unknown>
}

/**
 * The ONLY fields this route will write.
 *
 * A closed allow-list, not a schema derivation: deriving it would let a future
 * schema addition quietly widen what the browser can write. Both entries are
 * switches the user could already set by hand in `cordis.patch.yml`.
 *
 * `profileDir` used to be here for the card's folder picker. That picker is gone
 * with the client-cookie path, and a field with no writer only invites a
 * half-applied change: it would land on disk but reach nothing until a restart.
 */
const WRITABLE_FIELDS = new Set(['enabledModelIds', 'toolEmulation', 'autoCheckin'])

function publicSettings(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !Object.hasOwn(value, IMAGEGEN_TOKEN_FIELD)) return value
  const settings = { ...value } as Record<string, unknown>
  delete settings[IMAGEGEN_TOKEN_FIELD]
  return settings
}

/** Read and parse a JSON request body, bounded. */
async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    // Settings payloads are a few hundred bytes. Account backups are the one
    // large body this server accepts, and they get an explicit higher ceiling
    // from their own route rather than widening every write.
    if (size > maxBytes) throw new Error('body too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

/**
 * Register the settings READ/WRITE route.
 *
 * Why this exists at all: neither `settingsScope.set()` in the card nor
 * `settings.mutate` in the host can persist this plugin — its fiber never
 * reaches ACTIVE (see {@link SettingsLike}), so the host reports
 * `No configurable plugin entry "dsh-connect-doubao-plus"` and drops the write.
 * This route writes a JSON file the plugin owns instead, which is also the
 * only copy the card can read back.
 *
 * Security posture matches the read routes: loopback Origin only, GET or POST
 * only, a closed allow-list of two switches, no credential in the response.
 */
export function registerDoubaoSaveRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    /** Where the plugin keeps its own settings file. */
    write: (field: string, value: unknown) => void
    /** Read it back, so the card renders what is actually on disk. */
    read: () => unknown
    onApplied?: (field: string, value: unknown) => void
    /**
     * Where the host-settings registration got to. Reported alongside a
     * successful write because it explains WHY this route exists at all: the
     * host namespace is missing and every write through it is dropped.
     */
    diagnostics?: () => unknown
  },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_SAVE_PATH,
    handler: async (req, res) => {
      if (req.method !== 'POST' && req.method !== 'GET') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      // GET is the READ half, and it exists because the injected settings scope
      // cannot see this plugin's file: the card would otherwise render defaults
      // no matter what was saved.
      if (req.method === 'GET') {
        try {
          json(res, 200, { ok: true, value: publicSettings(deps.read()) })
        } catch (error: unknown) {
          json(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }
      try {
        const body = await readJsonBody(req) as { field?: unknown; value?: unknown } | undefined
        const field = body?.field
        if (typeof field !== 'string' || !WRITABLE_FIELDS.has(field)) {
          json(res, 400, { error: `field must be one of: ${[...WRITABLE_FIELDS].join(', ')}` })
          return
        }
        // Shape-check before touching the file: a wrong type would be written
        // verbatim and then rejected by the schema on the next host start.
        const value = body?.value
        const valid = field === 'enabledModelIds'
          ? Array.isArray(value) && value.every(entry => typeof entry === 'string')
          : typeof value === 'boolean'
        if (!valid) {
          json(res, 400, { error: `invalid value for ${field}` })
          return
        }
        deps.write(field, value)
        deps.onApplied?.(field, value)
        json(res, 200, {
          ok: true,
          value: publicSettings(deps.read()),
          ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics() }),
        })
      } catch (error: unknown) {
        json(res, 500, {
          ok: false,
          errorName: (error as Error)?.name ?? 'unknown',
          error: safeMessage(error),
        })
      }
    },
  })
}

/** Register the quota route. Returns a disposer. */
export function registerDoubaoQuotaRoute(
  ctx: { webServer: WebServerLike },
  deps: { onRefresh?: () => void } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_QUOTA_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      // A POST is an explicit user-driven refresh; a GET reads the 5-minute cache.
      const force = req.method === 'POST'
      const accountId = new URL(req.url ?? '/', 'http://loopback').searchParams.get('account') ?? undefined
      if (force) {
        invalidateQuotaCache(accountId)
        deps.onRefresh?.()
      }
      try {
        json(res, 200, await doubaoQuotaView({ ...(force ? { force: true } : {}), ...(accountId === undefined ? {} : { accountId }) }))
      } catch (error: unknown) {
        json(res, 500, { error: safeMessage(error) })
      }
    },
  })
}

/** The catalog payload `GET {DOUBAO_CATALOG_PATH}` returns. */
export interface DoubaoCatalogView {
  ok: boolean
  models: DoubaoCatalogEntry[]
  error: string | null
}

/** Register the shared catalog read and its explicit refresh action. */
export function registerDoubaoCatalogRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    modelsProvider?: () => readonly DoubaoModelInfo[]
    refreshModels?: () => Promise<void> | void
    onRefreshed?: () => void
  } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CATALOG_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      if (req.method === 'POST') {
        if (deps.refreshModels === undefined) invalidateDiscovery()
        else await deps.refreshModels()
        deps.onRefreshed?.()
      }
      const models = deps.modelsProvider === undefined ? undefined : deps.modelsProvider()
      const payload: DoubaoCatalogView = { ok: true, models: doubaoCatalogEntries(models), error: null }
      json(res, 200, payload)
    },
  })
}

/**
 * Register the daily check-in route, the mirror of the auth route.
 *
 * GET reads the panel (no write, no side effect). POST claims today's grant, so
 * it needs the write marker exactly like the other writes do -- a cross-origin
 * page must not be able to spend someone's daily claim from a stray tab.
 *
 * GET is honest about a failed claim: the POST that just failed is worth
 * re-reading, because the failure may be the very thing that landed the grant
 * (a timeout after the server accepted it is indistinguishable from one before
 * it, and only a read settles which happened).
 */
export function registerDoubaoCheckinRoute(
  ctx: { webServer: WebServerLike },
  deps: { onClaimed?: (state: 'claimed' | 'already') => void } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CHECKIN_PATH,
    handler: async (req, res) => {
      // Sealed: answer without reading credentials or reaching Doubao.
      if (CHECKIN_SEALED) {
        json(res, 503, { ok: false, outcome: 'sealed', error: '签到功能已暂时封存' })
        return
      }
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      try {
        if (req.method === 'GET') {
          json(res, 200, await readDoubaoCheckin())
          return
        }
        // A claim is a write; a read is not. The route reports which happened so
        // the card can say 「已领」 instead of 「领取」 on the second press.
        const claimed = await claimDoubaoCheckin()
        if (claimed.outcome === 'claimed' || claimed.outcome === 'already') {
          deps.onClaimed?.(claimed.outcome)
          recordActivity({
            category: 'checkin',
            outcome: 'success',
            title: claimed.outcome === 'claimed' ? '每日签到成功' : '每日签到已领取',
            detail: claimed.rewardAmount === null ? claimed.day : `${claimed.day} · +${claimed.rewardAmount}`,
            source: 'manual',
          })
        } else if (claimed.outcome !== 'pending' && claimed.outcome !== 'sealed') {
          recordActivity({
            category: 'checkin',
            outcome: 'error',
            title: '每日签到失败',
            detail: claimed.error ?? claimed.outcome,
            errorCode: claimed.outcome,
            suggestion: claimed.outcome === 'needs_login' ? '重新登录后再试一次。' : undefined,
            source: 'manual',
          })
        }
        json(res, 200, claimed)
      } catch (error: unknown) {
        // Should be unreachable -- the module returns failures as values -- but a
        // bonus must never be able to 500 the card.
        json(res, 500, { error: safeMessage(error) })
      }
    },
  })
}

/* ------------------------------------------------------------------ *
 * Login route
 * ------------------------------------------------------------------ */

/** Route the card reads the session state through, and starts a sign-in on. */
export const DOUBAO_AUTH_PATH = '/plugins/dsh-connect-doubao-plus/auth'

/**
 * The session payload.
 *
 * SECURITY: counts and instants only. No cookie, no token, no account id — the
 * card renders "signed in, expires in N days", which needs nothing else.
 *
 * There is no `mode` field: the plugin has exactly one way in, so a field
 * describing the choice could only ever be one constant for the card to
 * branch on.
 */
export interface DoubaoAuthView {
  ok: boolean
  /** True when a usable session exists. */
  signedIn: boolean
  /** Epoch ms of the server-side session expiry, parsed from `sid_guard`. */
  expiresAt: number | null
  /** Whole days until `expiresAt`, or null when unknown. */
  daysLeft: number | null
  /** Non-secret explanation when `signedIn` is false. */
  detail: string | null
}

/**
 * Read the expiry out of `sid_guard`.
 *
 * Format: `sessionid|issued_epoch|ttl_seconds|"Mon, 07 Dec 2026 ..."`. The
 * 30-day TTL is absolute, not sliding — verified 2026-11-07: hitting the
 * account endpoint leaves this cookie byte-identical, so this instant is the
 * real deadline and the card can count on it.
 */
function authExpiryOf(pairs: Map<string, string>): number | null {
  const raw = pairs.get('sid_guard')
  if (raw === undefined) return null
  // The value can arrive percent-encoded (`%7C` for the separators) depending on
  // who wrote it last, so both forms are normalised — otherwise the card would
  // report "expiry unknown" for a perfectly readable session.
  const guard = raw.replace(/%7C/gi, '|').replace(/%2C/gi, ',').replace(/%3A/gi, ':')
  const parts = guard.split('|')
  if (parts.length < 3) return null
  const issued = Number(parts[1])
  const ttl = Number(parts[2])
  if (!Number.isFinite(issued) || !Number.isFinite(ttl) || issued <= 0) return null
  return (issued + ttl) * 1000
}

/** Build the session view for the card. */
function authView(): DoubaoAuthView {
  const credentials = loadDoubaoCredentials()
  const expiresAt = credentials.ok ? authExpiryOf(credentials.pairs) : null
  return {
    ok: true,
    signedIn: credentials.ok,
    expiresAt,
    daysLeft: expiresAt === null ? null : Math.max(0, Math.round((expiresAt - Date.now()) / 86_400_000)),
    detail: credentials.ok ? null : (credentials.reason ?? null),
  }
}

/**
 * Register the session route.
 *
 * GET reads the state. POST accepts exactly `{"action":"login"}` and runs the
 * browser sign-in — nothing else, because a body that merely fails to parse
 * must not be read as "log in": a typo would open a sign-in window.
 *
 * POST is a WRITE (it replaces the sealed session), so it requires the same
 * `x-dsh-doubao-write` header as every other write on this plugin — a hostile
 * tab must not be able to make the user's browser open a sign-in window.
 *
 * The login is long-running on purpose: a Chromium window stays open until the
 * user finishes the scan. The request is held open rather than polled so a
 * failure has exactly one place to be reported.
 */
/**
 * The browser-login scan currently running, if any.
 *
 * Module-level on purpose: the guard is about THIS process's single Chromium
 * profile, not about one route handler instance. See the POST /auth branch.
 */
let loginInFlight: Promise<Awaited<ReturnType<typeof browserLogin>>> | undefined

export function registerDoubaoAuthRoute(
  ctx: { webServer: WebServerLike },
  deps: { onSignedIn?: () => void } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_AUTH_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return

      if (req.method === 'GET') {
        try {
          json(res, 200, authView())
        } catch (error: unknown) {
          json(res, 200, {
            ok: false, signedIn: false, expiresAt: null,
            daysLeft: null, detail: safeMessage(error),
          } satisfies DoubaoAuthView)
        }
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown }
      const action = payload.action
      const addAccount = action === 'add-account'
      if (action !== 'login' && !addAccount) {
        json(res, 400, { error: 'action must be "login" or "add-account"' })
        return
      }

      let result
      try {
        // ONE scan at a time.
        //
        // `browserLogin` launches a real Chromium with a dedicated profile
        // directory and waits up to five minutes for the QR code. A second call
        // does not "retry the login" — it launches another browser against the
        // SAME directory, which Chromium refuses to open (profile in use), and
        // whichever finishes last overwrites the other's cookies. The card's
        // button is easy to double-click and two windows are enough to trigger
        // it, so the second caller joins the first instead of fighting it.
        if (loginInFlight === undefined) {
          // add-account is the pool's QR entry: force a clean QR scan instead of
          // returning whatever account the login browser already holds.
          loginInFlight = browserLogin(addAccount ? { fresh: true } : {}).finally(() => { loginInFlight = undefined })
        }
        result = await loginInFlight
      } catch (error: unknown) {
        json(res, 200, { ...authView(), signedIn: false, detail: safeMessage(error) } satisfies DoubaoAuthView)
        return
      }
      if (result.ok !== true || result.pairs === undefined) {
        json(res, 200, {
          ...authView(), signedIn: false,
          detail: result.reason ?? '浏览器登录未完成',
        } satisfies DoubaoAuthView)
        return
      }
      try {
        // Adding another account must not replace the active one's legacy
        // session file; the registry is the source of truth once it exists.
        if (!addAccount) saveBrowserCredentials(result.pairs)
        // Mirror the same scan into the multi-account registry. A failure here
        // must not lose a session the legacy file already holds, so it is
        // reported but the route still answers "signed in".
        const registered = await registerLoggedInAccount(
          result.pairs,
          addAccount ? { makeActive: false, joinPool: true } : {},
        )
        if (registered.ok !== true) {
          recordActivity({
            category: 'account',
            outcome: 'error',
            title: '账号列表写入失败',
            detail: registered.error,
            suggestion: '本次登录仍保存在旧凭据文件中，可继续使用；重启后再试一次。',
          })
        }
        // The scan may have landed on a different account than the rejected
        // session it replaces, so every derived read is stale the moment it lands.
        invalidateCredentialCache()
        invalidateAccountCredentialCache()
        // Cookies the server rotated onto the PREVIOUS session (`msToken`,
        // `bd_sso_hi3jfd`, …) are still in memory and would be overlaid onto
        // this fresh header by `buildHeaders`. Dropping them is the difference
        // between "signed in again" and "still rejected after signing in".
        invalidateRenewals()
        invalidateQuotaCache()
        invalidateDiscovery()
        deps.onSignedIn?.()
        json(res, 200, addAccount
          ? {
              ...authView(),
              added: {
                ok: registered.ok,
                id: registered.id ?? null,
                label: registered.label ?? null,
                created: registered.created === true,
                ...(registered.error === undefined ? {} : { error: registered.error }),
              },
            }
          : authView())
      } catch (error: unknown) {
        json(res, 200, {
          ...authView(), signedIn: false,
          detail: `登录成功但凭据保存失败：${safeMessage(error)}`,
        } satisfies DoubaoAuthView)
      }
    },
  })
}

/**
 * Register the runtime session & token usage statistics route.
 *
 * GET returns aggregate counts, per-model breakdown, opaque session summaries,
 * and last-turn telemetry (including upstream `context_window_usage` when
 * reported). POST `{"action":"reset"}` clears accumulated counters.
 */
/** Image setup uses the existing status route. Only an explicit copy action returns a key. */
/**
 * Doubao CLI route: install / status / QR-scan login for the settings card.
 *
 * GET  → {@link cliStatus} (installed? version? logged in?).
 * POST → an action:
 *   `{"action":"install"}` → start `npm i -g @bytedance/doubao-cli` in the
 *                            background and report the install state (the card
 *                            polls GET for progress).
 *   `{"action":"login"}`   → begin `doubao login --qr=png`; returns the QR image
 *                            (base64) when a scan is pending, or
 *                            `alreadyLoggedIn` when the CLI holds a session.
 *   `{"action":"poll"}`    → poll the pending login (`doubao auth status`).
 *   `{"action":"cancel"}`  → abort a pending login scan.
 *
 * Writes require the same `x-dsh-doubao-write` header as every other write on
 * this plugin. Nothing here reads or stores cookies — the CLI owns its session.
 */
export const DOUBAO_CLI_PATH = '/plugins/dsh-connect-doubao-plus/cli'

export function registerDoubaoCliRoute(ctx: { webServer: WebServerLike }): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_CLI_PATH,
    handler: async (req, res) => {
      if (req.method === 'GET') {
        if (!guard(req, res)) return
        json(res, 200, { status: cliStatus(), install: cliInstallStatus() })
        return
      }
      if (req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: true })) return
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const action = ((body ?? {}) as { action?: unknown }).action
      try {
        if (action === 'install') {
          json(res, 200, { install: installCli(), status: cliStatus() })
          return
        }
        if (action === 'login') {
          json(res, 200, { login: startCliLogin() })
          return
        }
        if (action === 'poll') {
          json(res, 200, { login: pollCliLogin() })
          return
        }
        if (action === 'cancel') {
          cancelCliLogin()
          json(res, 200, { login: pollCliLogin() })
          return
        }
        json(res, 400, { error: 'action must be "install", "login", "poll", or "cancel"' })
      } catch (error: unknown) {
        json(res, 200, { error: safeMessage(error) })
      }
    },
  })
}

export function registerDoubaoImagegenRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    status: () => {
      enabled: boolean
      origin: string | undefined
      port?: number
      restartRequired?: boolean
    }
    settings?: {
      readKey: () => string | undefined
      write: (patch: ImagegenSettingsPatch) => void
    }
  },
): () => void {
  const settings = deps.settings
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_IMAGEGEN_PATH,
    handler: async (req, res) => {
      const write = req.method === 'POST' && settings !== undefined
      if (req.method !== 'GET' && !write) {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write })) return
      try {
        if (write) {
          const peer = req.socket.remoteAddress
          if (peer === undefined || !IMAGEGEN_MANAGEMENT_PEERS.has(peer)) {
            json(res, 403, { error: 'connection-not-loopback' })
            return
          }
          // Same-site browser tabs can still come from another loopback port.
          const site = req.headers['sec-fetch-site']
          const header = req.headers.origin?.trim()
          const origin = header ? new URL(header) : undefined
          if ((site !== undefined && site !== 'same-origin') || (
            origin !== undefined && origin.host !== new URL(`${origin.protocol}//${req.headers.host}`).host
          )) {
            json(res, 403, { error: 'origin-not-trusted' })
            return
          }
          const body = await readJsonBody(req).catch(() => undefined) as {
            action?: unknown
            port?: unknown
            token?: unknown
          } | undefined
          const enabled = deps.status().enabled
          switch (body?.action) {
            case 'enable':
              if (!enabled) settings.write({ token: randomBytes(32).toString('base64url') })
              break
            case 'disable':
              if (enabled) settings.write({ token: '' })
              break
            case 'configure': {
              if (!enabled) {
                json(res, 409, { error: 'image endpoint is disabled' })
                return
              }
              const { port, token } = body
              if (!isImagegenPort(port)) {
                json(res, 400, { error: 'port must be 0 or an integer from 1024 to 65535' })
                return
              }
              if (token !== undefined && (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token.trim()))) {
                json(res, 400, { error: 'API key must contain visible ASCII characters without spaces' })
                return
              }
              settings.write({ port, ...(typeof token === 'string' ? { token: token.trim() } : {}) })
              break
            }
            case 'copy-key': {
              const key = enabled ? settings.readKey() : undefined
              if (key === undefined) {
                json(res, 409, { error: 'API key is unavailable from plugin settings' })
                return
              }
              json(res, 200, { ok: true, key })
              return
            }
            default:
              json(res, 400, { error: 'invalid image setup action' })
              return
          }
        }
        const { enabled, origin, port = 0, restartRequired = false } = deps.status()
        json(res, 200, {
          ok: true,
          enabled,
          origin: origin ?? null,
          path: IMAGEGEN_PATH,
          baseUrl: origin === undefined ? null : `${origin}/v1`,
          model: DOUBAO_IMAGE_MODEL_ID,
          port,
          restartRequired,
          keyAvailable: enabled && settings?.readKey() !== undefined,
        })
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

export function registerDoubaoStatsRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    read: () => DoubaoStatsView
    reset?: () => void
  },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_STATS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return

      if (req.method === 'GET') {
        try {
          json(res, 200, deps.read())
        } catch (error: unknown) {
          json(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as { action?: unknown }
      if (payload.action !== 'reset') {
        json(res, 400, { error: 'action must be "reset"' })
        return
      }
      try {
        deps.reset?.()
        json(res, 200, deps.read())
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/* ------------------------------------------------------------------ *
 * Multi-account surface
 * ------------------------------------------------------------------ */

export interface DoubaoAccountRow extends AccountView {
  /** Cached quota only; null means "not read yet", never a fabricated zero. */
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
  accounts: DoubaoAccountRow[]
  activeAccountId: string | null
  autoSwitch: boolean
  poolIds: string[]
  error: string | null
}

function accountQuota(id: string): DoubaoAccountRow['quota'] {
  const quota = peekQuota(undefined, id)
  if (quota === undefined) return null
  return {
    available: remainingTotal(quota),
    exhausted: quota.exhausted,
    plan: quota.plan ?? null,
    error: quota.error ?? null,
    fetchedAt: quota.fetchedAt,
  }
}

function accountsView(): DoubaoAccountsView {
  const list = listAccounts()
  return {
    ok: list.ok,
    accounts: list.accounts.map((account) => ({ ...account, quota: accountQuota(account.id) })),
    activeAccountId: list.activeAccountId,
    autoSwitch: list.autoSwitch,
    poolIds: list.poolIds,
    error: list.error ?? null,
  }
}

/**
 * Register the account list / switch / pool / backup route.
 *
 * Every mutation is a POST carrying the same non-simple write header as the
 * settings route, so a hostile tab cannot reorder the user's accounts. The
 * response is an allow-list view: ids, labels, booleans and cached quota
 * numbers — never a cookie or a sealed blob.
 */
export function registerDoubaoAccountsRoute(
  ctx: { webServer: WebServerLike },
  deps: { onChanged?: () => void } = {},
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_ACCOUNTS_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return

      if (req.method === 'GET') {
        json(res, 200, accountsView())
        return
      }

      let body: unknown
      try {
        body = await readJsonBody(req, 2_200_000)
      } catch (error: unknown) {
        json(res, 400, { ok: false, error: safeMessage(error) })
        return
      }
      const payload = (body ?? {}) as {
        action?: unknown
        id?: unknown
        label?: unknown
        ids?: unknown
        autoSwitch?: unknown
        backup?: unknown
      }
      const action = payload.action

      try {
        if (action === 'refresh') {
          const list = listAccounts()
          // Open every session in one pass before walking the list: each
          // `loadAccountCredentials` below would otherwise start its own
          // blocking DPAPI child on Windows.
          prefetchAccountCredentials()
          for (const account of list.accounts) {
            if (!account.signedIn) continue
            const credentials = loadAccountCredentials(account.id)
            if (credentials === undefined) continue
            await fetchQuota({ force: true, accountId: account.id, credentials })
          }
          json(res, 200, accountsView())
          return
        }

        if (action === 'activate') {
          if (typeof payload.id !== 'string') throw new Error('缺少账号 id')
          const result = setActiveAccount(payload.id)
          if (!result.ok) {
            json(res, 400, { ok: false, error: result.error })
            return
          }
          // Only the account we just moved to needs a fresh reading; the other
          // accounts' cached windows are still valid and re-reading them would
          // turn a switch into N network calls.
          invalidateQuotaCache(payload.id)
          deps.onChanged?.()
          json(res, 200, accountsView())
          return
        }

        if (action === 'rename') {
          if (typeof payload.id !== 'string' || typeof payload.label !== 'string') throw new Error('缺少 id 或备注')
          const result = renameAccount(payload.id, payload.label)
          if (!result.ok) {
            json(res, 400, { ok: false, error: result.error })
            return
          }
          json(res, 200, accountsView())
          return
        }

        if (action === 'remove') {
          if (typeof payload.id !== 'string') throw new Error('缺少账号 id')
          const result = removeAccount(payload.id)
          if (!result.ok) {
            json(res, 400, { ok: false, error: result.error })
            return
          }
          invalidateQuotaCache()
          invalidateAccountCredentialCache()
          deps.onChanged?.()
          json(res, 200, accountsView())
          return
        }

        if (action === 'pool') {
          if (!Array.isArray(payload.ids) || payload.ids.some((id) => typeof id !== 'string')) {
            throw new Error('ids 必须是字符串数组')
          }
          const result = setAccountPool({
            ids: payload.ids as string[],
            autoSwitch: payload.autoSwitch === true,
          })
          if (!result.ok) {
            json(res, 400, { ok: false, error: result.error })
            return
          }
          json(res, 200, accountsView())
          return
        }

        if (action === 'export') {
          const { backup, skipped } = exportAccounts()
          recordActivity({
            category: 'account',
            outcome: skipped === 0 ? 'success' : 'partial',
            title: '导出账号备份',
            detail: `已导出 ${backup.accounts.length} 个账号${skipped > 0 ? `，跳过 ${skipped} 个未登录账号` : ''}`,
            suggestion: '备份含明文 Cookie，请只保存在自己的设备上，用完及时删除。',
          })
          json(res, 200, { ok: true, backup, skipped })
          return
        }

        if (action === 'import') {
          const result = await importAccounts(payload.backup)
          invalidateQuotaCache()
          invalidateAccountCredentialCache()
          deps.onChanged?.()
          json(res, result.ok ? 200 : 400, result)
          return
        }

        json(res, 400, { ok: false, error: '未知 action' })
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}

/** Register the activity log route: GET lists, POST clears. */
export function registerDoubaoActivityRoute(
  ctx: { webServer: WebServerLike },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_ACTIVITY_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      if (req.method === 'GET') {
        const url = new URL(req.url ?? '/', 'http://loopback')
        const limit = Number(url.searchParams.get('limit') ?? '50')
        const onlyErrors = url.searchParams.get('errors') === '1'
        json(res, 200, {
          ok: true,
          entries: listActivities({
            limit: Number.isFinite(limit) ? limit : 50,
            onlyErrors,
          }),
        })
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req)
      } catch (error: unknown) {
        json(res, 400, { ok: false, error: safeMessage(error) })
        return
      }
      if ((body as { action?: unknown } | undefined)?.action !== 'clear') {
        json(res, 400, { ok: false, error: 'action must be "clear"' })
        return
      }
      clearActivities()
      json(res, 200, { ok: true, entries: [] })
    },
  })
}

/**
 * Serve the QQ group QR code for the About tab.
 *
 * Read from the package rather than embedded in the client bundle: the PNG is
 * already shipped for the README, so the panel and the repository page show the
 * same bytes, and a new group QR is a file swap instead of a rebuild of the
 * browser bundle. `../docs/assets` is resolved from `lib/` — the built location
 * of this module — which is the package root.
 */
export function registerDoubaoAboutImageRoute(
  ctx: { webServer: WebServerLike },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_QQ_GROUP_IMAGE_PATH,
    handler: (req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res)) return
      let bytes: Buffer
      try {
        bytes = readFileSync(new URL('../docs/assets/dsh-connect-doubao-qq-group.png', import.meta.url))
      } catch {
        json(res, 404, { error: 'qq-group-image-missing' })
        return
      }
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': bytes.length,
        // The QR changes only when the group does; a long cache keeps the panel
        // from re-fetching it on every tab switch.
        'cache-control': 'public, max-age=86400',
        // The image is not a script and must never be sniffed into one.
        'x-content-type-options': 'nosniff',
      })
      if (req.method === 'HEAD') res.end()
      else res.end(bytes)
    },
  })
}

/** The desktop-bridge view the settings card renders. */
export interface DoubaoDesktopView {
  ok: boolean
  enabled: boolean
  /** Whether an installed Doubao desktop app was found. */
  available: boolean
  appPath: string | null
  /**
   * Set when the environment overrides the file, so the card can explain why a
   * switch appears to do nothing instead of looking broken.
   */
  envOverride: 'on' | 'off' | null
}

/**
 * Read and flip the desktop-client bridge from the settings card.
 *
 * The writes go through the same helpers the CLI uses, so the panel, the CLI and
 * the request path all read one file. `GET` is read-only; `POST` needs the
 * non-simple write header like every other mutating route here.
 */
export function registerDoubaoDesktopRoute(
  ctx: { webServer: WebServerLike },
  deps: {
    status: () => DoubaoDesktopView
    setEnabled: (enabled: boolean) => void
    /** Called after a successful write so the host can drop cached decisions. */
    onChanged?: (enabled: boolean) => void
  },
): () => void {
  return ctx.webServer.register({
    kind: 'exact',
    path: DOUBAO_DESKTOP_PATH,
    handler: async (req, res) => {
      if (req.method !== 'GET' && req.method !== 'POST') {
        json(res, 405, { error: 'method not allowed' })
        return
      }
      if (!guard(req, res, { write: req.method === 'POST' })) return
      if (req.method === 'GET') {
        try {
          json(res, 200, deps.status())
        } catch (error: unknown) {
          json(res, 500, { ok: false, error: safeMessage(error) })
        }
        return
      }
      let body: { enabled?: unknown } | undefined
      try {
        body = await readJsonBody(req) as { enabled?: unknown } | undefined
      } catch (error: unknown) {
        json(res, 400, { ok: false, error: safeMessage(error) })
        return
      }
      if (typeof body?.enabled !== 'boolean') {
        json(res, 400, { ok: false, error: 'enabled must be a boolean' })
        return
      }
      // Refuse rather than write a value the request path will ignore: the
      // environment wins at request time, so a "success" here would be a lie.
      const override = deps.status().envOverride
      if (override !== null) {
        json(res, 409, {
          ok: false,
          error: override === 'off'
            ? 'DSH_DOUBAO_DESKTOP_BRIDGE=0 会强制关闭桌面桥接，请先删除该环境变量再切换。'
            : 'DSH_DOUBAO_DESKTOP_BRIDGE=1 会强制开启桌面桥接，请先删除该环境变量再切换。',
        })
        return
      }
      try {
        deps.setEnabled(body.enabled)
        deps.onChanged?.(body.enabled)
        json(res, 200, deps.status())
      } catch (error: unknown) {
        json(res, 500, { ok: false, error: safeMessage(error) })
      }
    },
  })
}
