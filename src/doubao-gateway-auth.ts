/**
 * Gateway identity management (login / logout) and account-consistency check
 * against the Doubao CLI's own session.
 *
 * The companion gateway (`doubao-gw`) holds a web login Cookie for its HTTP
 * path (quota, check-in and session creation). The CLI holds its own native
 * login. Both must be the SAME Doubao account for the "gateway opens a session
 * -> CLI resumes it" handoff to stay on one account. This module reads both identities'
 * `user_id` and reports whether they match; login/logout drive the gateway's
 * admin `/identity/login` and `/identity/clear` endpoints.
 *
 * No cookie value is ever returned to the card; only non-secret summaries.
 *
 * @module dsh-connect-doubao-plus/gateway-auth
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { findCli } from './doubao-acp.ts'
import { gatewayConfig } from './doubao-gateway.ts'
import { ensureGateway, gatewayLifecycleStatusLine } from './doubao-gateway-lifecycle.ts'
import { buildHeaders } from './doubao-upstream.ts'
import { CAMPAIGN_PARAMS } from './doubao-checkin.ts'
import { gatewayDataDir, gatewayWebCredentials } from './doubao-credential-fallback.ts'

export interface GatewayAuthView {
  ok: boolean
  /**
   * What the bundled-gateway lifecycle found or did on this call: whether the
   * gateway package ships with the install, where its state lives, and whether
   * we had to initialise or start it. Rendered by the panel so a failure says
   * what was tried instead of just "fetch failed".
   */
  lifecycle?: {
    gatewayDir: string | null
    dataDir: string
    url: string
    initialised: boolean
    reachable: boolean
    action: string
    detail: string | null
  }
  /** True when the gateway's identity can be read and is valid. */
  signedIn: boolean
  /** Doubao user_id from the gateway identity (non-secret). */
  gatewayUserId: string | null
  /** Doubao user_id from `doubao auth status` (non-secret). */
  cliUserId: string | null
  /** True when both sides resolved the same user_id. */
  sameAccountAsCli: boolean
  accountName: string | null
  source: string | null
  cookieCount: number | null
  gatewayUrl: string
  detail: string | null
}

/** Locate `data/admin.json` next to the gateway's identity file. */
export function gatewayAdminToken(): string | null {
  const dir = gatewayDataDir()
  if (dir === undefined) return null
  const file = join(dir, 'admin.json')
  if (!existsSync(file)) return null
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { token?: unknown }
    return typeof doc.token === 'string' && doc.token !== '' ? doc.token : null
  } catch {
    return null
  }
}

/** Read the CLI's own user id from `doubao auth status`. Never a cookie. */
export function cliAuthUserId(): string | null {
  const exe = findCli()
  if (exe === undefined) return null
  try {
    const raw = execFileSync(exe, ['auth', 'status'], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
    const m = raw.match(/用户\s*ID[：:\s]*([0-9]+)/i) ?? raw.match(/user[_ ]?id[：:\s=]*([0-9]+)/i)
    return m?.[1] ?? null
  } catch {
    return null
  }
}

/** Read the user_id behind the gateway's web cookie via the passport API. */
export async function gatewayIdentityUserId(): Promise<string | null> {
  const creds = gatewayWebCredentials().credentials
  if (creds === undefined || !creds.ok) return null
  try {
    const url = `https://www.doubao.com/passport/account/info/v2/?${new URLSearchParams({
      ...CAMPAIGN_PARAMS,
      device_platform: 'web',
    }).toString()}`
    const res = await fetch(url, {
      headers: buildHeaders(creds, { accept: 'application/json' }),
      signal: AbortSignal.timeout(8_000),
    })
    if (!res.ok) return null
    const body = await res.json() as { data?: { user_id_str?: unknown; user_id?: unknown } }
    const raw = body.data?.user_id_str ?? body.data?.user_id
    if (typeof raw === 'string' && /^\d+$/.test(raw)) return raw
    if (typeof raw === 'number') return String(raw)
    return null
  } catch {
    return null
  }
}

/** Non-secret gateway identity + account-consistency summary. */
export async function gatewayAuthStatus(): Promise<GatewayAuthView> {
  // A fresh install has no gateway running yet: bring up the bundled one before
  // reporting, so the panel heals itself instead of showing "fetch failed".
  const lifecycle = await ensureGateway()
  const cfg = gatewayConfig()
  let signedIn = false
  let accountName: string | null = null
  let source: string | null = null
  let cookieCount: number | null = null
  let detail: string | null = null
  try {
    const res = await fetch(`${cfg.url}/healthz`, { signal: AbortSignal.timeout(5_000) })
    if (res.ok) {
      const body = await res.json() as {
        identity?: { ok?: boolean; source?: string; account_name?: string | null; cookie_count?: number; error?: string }
      }
      signedIn = body.identity?.ok === true
      accountName = body.identity?.account_name ?? null
      source = body.identity?.source ?? null
      cookieCount = body.identity?.cookie_count ?? null
      detail = body.identity?.error ?? null
    } else {
      detail = `网关 HTTP ${res.status}`
    }
  } catch (error) {
    detail = `无法连接 doubao-gw（${cfg.url}）：${(error as Error).message}`
  }
  const [gatewayUserId, cliUserId] = await Promise.all([
    signedIn ? gatewayIdentityUserId() : Promise.resolve(null),
    Promise.resolve(cliAuthUserId()),
  ])
  return {
    ok: true,
    signedIn,
    gatewayUserId,
    cliUserId,
    sameAccountAsCli: gatewayUserId !== null && cliUserId !== null && gatewayUserId === cliUserId,
    accountName,
    source,
    cookieCount,
    gatewayUrl: cfg.url,
    detail,
    lifecycle: {
      gatewayDir: lifecycle.gatewayDir,
      dataDir: lifecycle.dataDir,
      url: lifecycle.url,
      initialised: lifecycle.initialised,
      reachable: lifecycle.reachable,
      action: lifecycle.action,
      detail: lifecycle.detail,
    },
  }
}

/**
 * Drive the gateway's admin identity/login or identity/clear. Returns the
 * fresh status view plus an error detail (no secrets) when a step fails.
 */
export async function gatewayAuthAction(
  action: 'login' | 'logout',
  options: { launchClient?: boolean; cdpPort?: string } = {},
): Promise<GatewayAuthView & { actionOk: boolean; actionDetail: string | null }> {
  // The bundled gateway may not be running yet (fresh install): bring it up
  // before asking it for anything, so the panel never reports a bare
  // "fetch failed" for a gateway that simply was not started.
  const lifecycle = await ensureGateway()
  const cfg = gatewayConfig()
  const token = gatewayAdminToken()
  if (token === null) {
    return {
      ...(await gatewayAuthStatus()),
      actionOk: false,
      actionDetail: `未找到网关 admin token（${lifecycle.dataDir}\admin.json）。${gatewayLifecycleStatusLine(lifecycle)}`,
    }
  }
  const endpoint = action === 'login' ? 'identity/login' : 'identity/clear'
  // Login may need to start the desktop client itself (fresh machines have no
  // CDP port open); the gateway then launches it with a loopback debug port.
  const requestBody = action === 'login'
    ? JSON.stringify({
        ...(options.launchClient === true ? { launch: true } : {}),
        ...(options.cdpPort !== undefined && options.cdpPort !== '' ? { cdp: options.cdpPort } : {}),
      })
    : '{}'
  let actionOk = false
  let actionDetail: string | null = null
  try {
    const res = await fetch(`${cfg.url}/admin/api/${endpoint}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: requestBody,
      signal: AbortSignal.timeout(options.launchClient === true ? 330_000 : 120_000),
    })
    const body = await res.json().catch(() => ({})) as { ok?: boolean; detail?: string; error?: { message?: string } }
    actionOk = res.ok && body.ok === true
    actionDetail = body.detail ?? body.error?.message ?? (actionOk ? null : `HTTP ${res.status}`)
  } catch (error) {
    actionDetail = (error as Error).message
  }
  return { ...(await gatewayAuthStatus()), actionOk, actionDetail }
}
