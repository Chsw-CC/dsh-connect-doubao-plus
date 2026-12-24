/**
 * Credential fallback: derive a web session from the doubao-gw companion's
 * identity when the plugin's own sealed browser session is missing.
 *
 * WHY: chat is ACP-only (the CLI owns its own login), so the sealed web session
 * that check-in / quota / model discovery need is no longer produced by a card
 * flow the user necessarily ran. The companion gateway maintains its own
 * identity (from the Doubao desktop client over CDP) in `data/identity.json`.
 * When both processes run on the same machine — the supported topology — that
 * file is a valid web session this plugin can reuse for its HTTP surfaces.
 *
 * STABILITY-first design:
 *   - The gateway's location is explicit: `dataDir` in `~/.dsh/doubao-gw.json`
 *     (or `DOUBAO_GW_DATA_DIR`). Nothing is guessed; when the field is absent
 *     the fallback is simply unavailable and the caller falls through to
 *     guidance.
 *   - The file is read locally; the cookie never crosses the network.
 *   - The gateway identity is NOT written into the plugin's sealed session —
 *     no state mutation, so a gateway outage can never poison the plugin's own
 *     store. Each consumer re-resolves per call (cheap: one small file read).
 *
 * @module dsh-connect-doubao-plus/credential-fallback
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DoubaoCredentials } from './doubao-auth.ts'
import { GATEWAY_CONFIG_PATH } from './doubao-gateway.ts'

export const GATEWAY_CREDENTIAL_SOURCE = 'gateway-fallback'

export interface GatewayIdentityFile {
  cookie: string
  ua?: string
  device_id?: string
  web_id?: string
  account_name?: string
  saved_at?: number
  [key: string]: unknown
}

export interface GatewayFallbackResult {
  ok: boolean
  credentials?: DoubaoCredentials
  /** Absolute path of the identity file the cookies came from. */
  identityFile?: string
  reason?: string
}

/** The gateway data dir the user configured, or undefined. */
export function gatewayDataDir(): string | undefined {
  const fromEnv = (process.env.DOUBAO_GW_DATA_DIR ?? '').trim()
  if (fromEnv !== '') return fromEnv
  try {
    const raw = readFileSync(GATEWAY_CONFIG_PATH(), 'utf8')
    const parsed = JSON.parse(raw) as { dataDir?: unknown }
    if (typeof parsed.dataDir === 'string' && parsed.dataDir.trim() !== '') {
      return parsed.dataDir.trim()
    }
  } catch {
    // No config file / unreadable: the fallback is simply unavailable.
  }
  return undefined
}

/** Parse a `Cookie:` header string into pairs. */
function parseCookiePairs(header: string): Map<string, string> {
  const pairs = new Map<string, string>()
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    pairs.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim())
  }
  return pairs
}

/**
 * A usable web session needs at minimum the session core; the campaign /
 * quota surfaces also read `sid_guard`. Requiring the same two the gateway's
 * own health check treats as critical keeps this fallback honest.
 */
const FALLBACK_REQUIRED_COOKIES = ['sessionid', 'sessionid_ss'] as const

/** Resolve web credentials from the companion gateway's identity file. */
export function gatewayWebCredentials(): GatewayFallbackResult {
  const dataDir = gatewayDataDir()
  if (dataDir === undefined) {
    return { ok: false, reason: '未配置豆包网关数据目录（~/.dsh/doubao-gw.json 的 dataDir 字段）' }
  }
  const identityFile = join(dataDir, 'identity.json')
  if (!existsSync(identityFile)) {
    return { ok: false, reason: `豆包网关身份文件不存在：${identityFile}` }
  }
  let doc: GatewayIdentityFile
  try {
    doc = JSON.parse(readFileSync(identityFile, 'utf8')) as GatewayIdentityFile
  } catch (error) {
    return { ok: false, reason: `豆包网关身份文件不可读：${(error as Error).message}` }
  }
  if (typeof doc.cookie !== 'string' || doc.cookie === '') {
    return { ok: false, reason: '豆包网关身份文件里没有 Cookie' }
  }
  const pairs = parseCookiePairs(doc.cookie)
  const missing = FALLBACK_REQUIRED_COOKIES.filter((name) => {
    const value = pairs.get(name)
    return value === undefined || value === ''
  })
  if (missing.length > 0) {
    return { ok: false, reason: `豆包网关身份缺少会话核心 Cookie：${missing.join(', ')}` }
  }
  const header = [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  return {
    ok: true,
    identityFile,
    credentials: {
      header,
      pairs,
      ok: true,
    },
  }
}
