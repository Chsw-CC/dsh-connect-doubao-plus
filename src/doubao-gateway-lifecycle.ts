/**
 * Companion-gateway lifecycle: find, initialise and start `doubao-gw`.
 *
 * WHY THIS EXISTS: the gateway is Python and ships inside this package
 * (`gateway/`), but nothing used to start it. An installed user therefore had
 * no listener on the gateway port and no `data/admin.json`, which surfaced in
 * the panel as two unrelated-looking errors — "无法连接 doubao-gw: fetch failed"
 * and "未找到网关 admin token". This module closes that gap:
 *
 *   1. locate the bundled gateway directory (this package's own `gateway/`),
 *   2. resolve a user-level data dir (default `~/.dsh/doubao-gw`, overridable
 *      via `dataDir` in `~/.dsh/doubao-gw.json` or `DOUBAO_GW_DATA_DIR`) so
 *      gateway state survives reinstalls and never lands in `node_modules`,
 *   3. initialise it once (`python -m doubao_gw.cli init`), which creates
 *      `config.json`, `keys.json` and `admin.json`,
 *   4. start it when unreachable (`python -m doubao_gw.gateway`), detached,
 *      logging to `<dataDir>/gateway.log`,
 *   5. write `~/.dsh/doubao-gw.json` with the resolved url + dataDir + apiKey
 *      so every other code path (quota, check-in fallback, auth) agrees.
 *
 * Everything here is idempotent and never throws: callers get a status object
 * they can render.
 *
 * @module dsh-connect-doubao-plus/gateway-lifecycle
 */
import { execFileSync, spawn } from 'node:child_process'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { GATEWAY_CONFIG_PATH, gatewayConfig, invalidateGatewayConfig } from './doubao-gateway.ts'
import { gatewayDataDir } from './doubao-credential-fallback.ts'
import { homeDir } from './doubao-profile.ts'

/** Default port the bundled gateway listens on when nothing overrides it. */
export const GATEWAY_DEFAULT_PORT = 18791
/** User-level home for gateway state (config, keys, identity, usage, log). */
export const GATEWAY_STATE_DIR = (): string => join(homeDir(), '.dsh', 'doubao-gw')

export interface GatewayLifecycleStatus {
  /** Absolute path of the bundled gateway package, or null when absent. */
  gatewayDir: string | null
  /** Data dir the gateway will use. */
  dataDir: string
  /** Resolved http url other code paths should call. */
  url: string
  initialised: boolean
  /** True when /healthz answered. */
  reachable: boolean
  /** What we just did (init / start / none) and why. */
  action: 'none' | 'initialised' | 'started' | 'already-running' | 'python-missing' | 'start-failed'
  detail: string | null
}

/** Locate the bundled `gateway/` directory shipped inside this package. */
export function bundledGatewayDir(): string | null {
  const candidates: string[] = []
  try {
    // lib/index.js -> <pkg>/gateway ; lib/chunk.js -> <pkg>/gateway
    const here = dirname(fileURLToPath(import.meta.url))
    candidates.push(join(here, '..', 'gateway'), join(here, 'gateway'), join(here, '..', '..', 'gateway'))
  } catch {
    // import.meta.url unavailable (bundled oddly): fall through to cwd probes.
  }
  candidates.push(join(process.cwd(), 'gateway'))
  for (const dir of candidates) {
    if (existsSync(join(dir, 'doubao_gw', 'cli.py'))) return dir
  }
  return null
}

/** Resolve the data dir, creating the user-level default when unconfigured. */
export function resolveGatewayDataDir(): string {
  const configured = gatewayDataDir()
  if (configured !== undefined) return configured
  const dir = GATEWAY_STATE_DIR()
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    // Unwritable home: callers surface the failure through /healthz anyway.
  }
  return dir
}

function findPython(): string | null {
  const candidates = [
    process.env.DOUBAO_GW_PYTHON,
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Python', 'Python314', 'python.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Python', 'Python313', 'python.exe'),
    'python',
    'py',
  ].filter((c): c is string => typeof c === 'string' && c !== '')
  for (const cmd of candidates) {
    try {
      execFileSync(cmd, ['--version'], { stdio: 'ignore', timeout: 5_000, windowsHide: true })
      return cmd
    } catch {
      // try next
    }
  }
  return null
}

/**
 * Environment for gateway child processes.
 *
 * The gateway reads `DOUBAO_GW_DATA` / `DOUBAO_GW_ENV` (see
 * `gateway/doubao_gw/config.py`), while this plugin's own resolver uses
 * `DOUBAO_GW_DATA_DIR`. Both names must be set to the same directory, or the
 * gateway silently falls back to `<repo>/data` and the plugin then looks for
 * `admin.json` in a directory the gateway never wrote to.
 */
function gatewayChildEnv(dataDir: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DOUBAO_GW_DATA: dataDir,
    DOUBAO_GW_DATA_DIR: dataDir,
    DOUBAO_GW_ENV: join(dataDir, '.env'),
  }
}

/** Read admin.json's token from a data dir, if initialised. */
export function readAdminTokenFrom(dataDir: string): string | null {
  const file = join(dataDir, 'admin.json')
  if (!existsSync(file)) return null
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { token?: unknown }
    return typeof doc.token === 'string' && doc.token !== '' ? doc.token : null
  } catch {
    return null
  }
}

const LOCAL_KEY_PREFIX = 'sk-doubao-'
const ADMIN_TOKEN_PREFIX = 'adm_'

/**
 * Whether a stored token is the gateway admin token. The admin token only
 * opens `/admin/api/*`; `/v1/*` rejects it with 401 `invalid_api_key`, so it
 * must never be persisted as `apiKey` (doing so makes quota/models look like
 * an expired Doubao session even when the gateway identity is perfectly fine).
 */
export function isAdminToken(token: unknown): token is string {
  return typeof token === 'string' && token.startsWith(ADMIN_TOKEN_PREFIX)
}

type KeyProbe = 'ok' | 'rejected' | 'transient' | 'missing'

/**
 * Probe a candidate local API key without mistaking a slow upstream catalog
 * refresh for an invalid key. The gateway authenticates before calling
 * `catalog.ensure_fresh()` (up to ~20 s), so only an explicit 401/403 proves
 * the key is rejected; timeouts, network errors and 5xx preserve it.
 */
async function probeLocalApiKey(url: string, apiKey: string, timeoutMs = 25_000): Promise<KeyProbe> {
  if (apiKey === '') return 'missing'
  if (isAdminToken(apiKey)) return 'rejected'
  try {
    const res = await fetch(`${url}/v1/models`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.ok) return 'ok'
    return res.status === 401 || res.status === 403 ? 'rejected' : 'transient'
  } catch {
    return 'transient'
  }
}

/** Resolve the key that `gatewayConfig()` actually uses, in its own priority order. */
function effectiveGatewayKey(doc: Record<string, unknown>): string {
  const envKey = (process.env.DOUBAO_GW_API_KEY ?? '').trim()
  if (envKey !== '') return envKey
  const fileKey = typeof doc.apiKey === 'string'
    ? doc.apiKey
    : (typeof doc.key === 'string' ? doc.key : '')
  if (fileKey.trim() !== '') return fileKey.trim()
  const keyFile = (process.env.DOUBAO_GW_KEY_FILE ?? '').trim()
  if (keyFile !== '' && existsSync(keyFile)) {
    try {
      return readFileSync(keyFile, 'utf8').trim()
    } catch {
      return ''
    }
  }
  return ''
}

/** Only loopback URLs may receive the admin token on an automatic status path. */
function isLoopbackUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

function configWritable(file: string): boolean {
  try {
    accessSync(existsSync(file) ? file : dirname(file), constants.W_OK)
    return true
  } catch {
    return false
  }
}

const repairInFlight = new Map<string, Promise<void>>()

/**
 * Mint a plugin-owned local API key through the gateway's admin API.
 *
 * The gateway keeps its key table in process memory, so creating a key with a
 * separate `python -m doubao_gw.cli keys create` process would write keys.json
 * without the running gateway ever seeing it. The admin endpoint mutates the
 * live KeyStore, so the returned `sk-doubao-…` token works immediately.
 * Never call this with anything other than the admin token from `admin.json`.
 */
export async function mintGatewayApiKey(url: string, adminToken: string, label = 'dsh-desktop-plugin'): Promise<string | null> {
  if (!isAdminToken(adminToken)) return null
  try {
    const res = await fetch(`${url}/admin/api/keys`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ label, scopes: ['models:read', 'chat:write'] }),
      signal: AbortSignal.timeout(5_000),
    })
    if (!res.ok) return null
    const body = (await res.json()) as { token?: unknown }
    return typeof body.token === 'string' && body.token.startsWith(LOCAL_KEY_PREFIX) ? body.token : null
  } catch {
    return null
  }
}

/**
 * Persist the resolved url/dataDir and make sure `apiKey` is a local API key
 * the running gateway accepts. Exported for tests.
 *
 * - an existing working `sk-doubao-…` key is left untouched (idempotent);
 * - a missing key, a key the gateway rejects, or the admin token written by
 *   older versions is replaced with a freshly minted local key;
 * - when minting is impossible (gateway unreachable, admin token missing) an
 *   existing non-admin key is kept as-is, but a stored admin token is dropped
 *   so callers report "API key 未配置" instead of a bogus "登录态已失效".
 */
export async function persistGatewayConfig(
  url: string,
  dataDir: string,
  options: { allowMint?: boolean } = {},
): Promise<void> {
  const file = GATEWAY_CONFIG_PATH()
  const dedupeKey = `${file}|${url}|${dataDir}|${options.allowMint ?? true}`
  const existingRepair = repairInFlight.get(dedupeKey)
  if (existingRepair !== undefined) return await existingRepair
  const repair = (async () => {
    try {
      mkdirSync(dirname(file), { recursive: true })
      const initial = existsSync(file)
        ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)
        : {}
      const candidate = effectiveGatewayKey(initial)
      const probe = await probeLocalApiKey(url, candidate)
      if (probe !== 'rejected' && probe !== 'missing') {
        // Keep transient failures and valid keys untouched; never mint or
        // rewrite the key file on a slow/errored probe.
        if (initial.url === url && initial.dataDir === dataDir) return
        const latest = existsSync(file)
          ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)
          : {}
        latest.url = url
        latest.dataDir = dataDir
        writeFileSync(file, JSON.stringify(latest, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
        try { chmodSync(file, 0o600) } catch { /* Windows or read-only mount */ }
        invalidateGatewayConfig()
        return
      }
      if (options.allowMint === false || !isLoopbackUrl(url) || !configWritable(file)) return
      const adminToken = readAdminTokenFrom(dataDir)
      const minted = adminToken === null ? null : await mintGatewayApiKey(url, adminToken)
      if (minted === null && !(isAdminToken(initial.apiKey) || isAdminToken(initial.key))) return
      // Re-read after network operations so operator edits are not clobbered.
      const latest = existsSync(file)
        ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>)
        : {}
      latest.url = url
      latest.dataDir = dataDir
      if (minted !== null) {
        latest.apiKey = minted
        delete latest.key
      } else {
        if (isAdminToken(latest.apiKey)) delete latest.apiKey
        if (isAdminToken(latest.key)) delete latest.key
      }
      writeFileSync(file, JSON.stringify(latest, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      try { chmodSync(file, 0o600) } catch { /* Windows or read-only mount */ }
      invalidateGatewayConfig()
    } catch {
      // Config write is best-effort; the gateway itself is already up.
    }
  })()
  repairInFlight.set(dedupeKey, repair)
  try {
    await repair
  } finally {
    repairInFlight.delete(dedupeKey)
  }
}

async function healthz(url: string, timeoutMs = 1_500): Promise<boolean> {
  try {
    const res = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(timeoutMs) })
    return res.ok
  } catch {
    return false
  }
}

/**
 * Make sure a gateway exists and is listening; return what was found/done.
 * Safe to call on every panel load and before every gateway action.
 */
export async function ensureGateway(): Promise<GatewayLifecycleStatus> {
  const gatewayDir = bundledGatewayDir()
  const dataDir = resolveGatewayDataDir()
  const cfg = gatewayConfig()
  const url = cfg.url !== '' ? cfg.url : `http://127.0.0.1:${GATEWAY_DEFAULT_PORT}`
  const status: GatewayLifecycleStatus = {
    gatewayDir,
    dataDir,
    url,
    initialised: readAdminTokenFrom(dataDir) !== null,
    reachable: await healthz(url),
    action: 'none',
    detail: null,
  }
  if (status.reachable) {
    status.action = 'already-running'
    // The panel calls this on every load: also repair a missing/rejected apiKey.
    await persistGatewayConfig(url, dataDir, { allowMint: isLoopbackUrl(url) })
    return status
  }
  if (gatewayDir === null) {
    status.action = 'start-failed'
    status.detail = '未找到随包分发的 gateway/ 目录（npm 包 files 白名单可能漏了 gateway）'
    return status
  }
  const python = findPython()
  if (python === null) {
    status.action = 'python-missing'
    status.detail = '未找到 Python 3.10+，无法启动伴随网关'
    return status
  }
  // 1) initialise when the data dir has no admin token.
  if (!status.initialised) {
    try {
      execFileSync(python, ['-m', 'doubao_gw.cli', 'init', '--port', String(GATEWAY_DEFAULT_PORT)], {
        cwd: gatewayDir,
        env: gatewayChildEnv(dataDir),
        stdio: 'ignore',
        timeout: 60_000,
        windowsHide: true,
      })
      status.initialised = readAdminTokenFrom(dataDir) !== null
      status.action = 'initialised'
    } catch (error) {
      status.action = 'start-failed'
      status.detail = `网关初始化失败：${(error as Error).message.slice(0, 200)}`
      return status
    }
  }
  // 2) start it detached.
  try {
    const logPath = join(dataDir, 'gateway.log')
    const child = spawn(python, ['-m', 'doubao_gw.gateway'], {
      cwd: gatewayDir,
      env: gatewayChildEnv(dataDir),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    status.action = 'started'
    status.detail = `已启动伴随网关（日志 ${logPath}）`
    // 3) wait briefly for the listener.
    for (let i = 0; i < 20; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      if (await healthz(url, 1_000)) {
        status.reachable = true
        break
      }
    }
    if (!status.reachable) {
      status.action = 'start-failed'
      status.detail = `网关进程已拉起但 ${url} 未就绪，详见 ${logPath}`
    }
  } catch (error) {
    status.action = 'start-failed'
    status.detail = `网关启动失败：${(error as Error).message.slice(0, 200)}`
  }
  // 4) persist the resolved config so every code path agrees, provisioning a
  //    local API key when needed (the admin token is not valid on /v1/*).
  await persistGatewayConfig(url, dataDir)
  return status
}

/** One-line, non-secret summary of what the lifecycle found or did. */
export function gatewayLifecycleStatusLine(status: GatewayLifecycleStatus): string {
  const parts = [`网关目录 ${status.gatewayDir ?? '未找到'}`, `数据目录 ${status.dataDir}`, `地址 ${status.url}`]
  if (status.detail !== null && status.detail !== '') parts.push(status.detail)
  return parts.join('；') + '。'
}
