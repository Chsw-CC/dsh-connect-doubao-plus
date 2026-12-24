/**
 * CLI-driven account overview: model catalog, credit balance, and daily
 * check-in.
 *
 *   - Models come from `doubao model list --json` (official CLI, no cookie).
 *   - Credit balance comes from the official subscription overview endpoint
 *     (`POST /alice/commerce/sale/subscription/overview/`, body
 *     `{"product_line":"membership"}`), which needs only the login cookie and
 *     no msToken/a_bogus signature. Credentials resolve exactly like check-in:
 *     sealed web session → companion gateway identity (local file).
 *   - Daily check-in reuses the plugin's browser-signed check-in flow (the
 *     campaign endpoints reject direct calls without the page runtime's
 *     msToken / a_bogus signature).
 *
 * @module dsh-connect-doubao-plus/cli-info
 */
import { execFileSync } from 'node:child_process'
import type { DoubaoCredentials } from './doubao-auth.ts'
import { loadDoubaoCredentials } from './doubao-auth.ts'
import { gatewayWebCredentials } from './doubao-credential-fallback.ts'
import { findCli } from './doubao-acp.ts'
import { buildHeaders } from './doubao-upstream.ts'
import { readDoubaoCheckin, claimDoubaoCheckin, beijingDayKey, CAMPAIGN_PARAMS } from './doubao-checkin.ts'

export interface CliModelInfo {
  id: string
  name: string
  isDefault: boolean
  efforts: string[]
  defaultEffort: string
}

export interface CliAccountOverview {
  models: CliModelInfo[]
  /** Remaining available credits, when the subscription overview answered. */
  credit: number | null
  creditError: string | null
  /** Whether the CLI's own auth status reports a verified session. */
  cliLoggedIn: boolean
  checkin: Awaited<ReturnType<typeof readDoubaoCheckin>>
}

/** Parse `doubao model list --json` output (skipping [cli-chat] log lines). */
export function parseCliModelList(raw: string): CliModelInfo[] {
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let parsed: unknown
    try { parsed = JSON.parse(trimmed) } catch { continue }
    const result = (parsed as { result?: { type?: string; models?: unknown } }).result
    if (result?.type !== 'model_list' || !Array.isArray(result.models)) continue
    return result.models.flatMap((m): CliModelInfo[] => {
      const row = m as Record<string, unknown>
      if (typeof row.id !== 'string' || typeof row.name !== 'string') return []
      return [{
        id: row.id,
        name: row.name,
        isDefault: row.is_default === true,
        efforts: Array.isArray(row.efforts) ? row.efforts.filter((e): e is string => typeof e === 'string') : [],
        defaultEffort: typeof row.default_effort === 'string' ? row.default_effort : '',
      }]
    })
  }
  return []
}

/** Read the live model catalog from the installed Doubao CLI. */
export function readCliModelCatalog(): { ok: boolean; models: CliModelInfo[]; error?: string } {
  const exe = findCli()
  if (exe === undefined) return { ok: false, models: [], error: '未找到豆包 CLI' }
  try {
    const raw = execFileSync(exe, ['model', 'list', '--json'], { encoding: 'utf8', timeout: 60_000, windowsHide: true })
    return { ok: true, models: parseCliModelList(raw) }
  } catch (error) {
    return { ok: false, models: [], error: (error as Error).message.slice(0, 200) }
  }
}

/** Resolve web credentials using the same order as check-in. */
export function resolveWebCredentials(): { ok: boolean; credentials?: DoubaoCredentials; reason?: string } {
  const sealed = loadDoubaoCredentials()
  if (sealed.ok) return { ok: true, credentials: sealed }
  const fallback = gatewayWebCredentials()
  if (fallback.ok && fallback.credentials !== undefined) return { ok: true, credentials: fallback.credentials }
  return { ok: false, reason: sealed.reason ?? fallback.reason ?? '没有可用的网页会话' }
}

/**
 * Read the account's remaining credit balance from the subscription overview
 * endpoint. Never throws: failures degrade to `credit: null, creditError`.
 */
export async function readDoubaoCredit(): Promise<{ credit: number | null; error: string | null }> {
  const resolved = resolveWebCredentials()
  if (!resolved.ok || resolved.credentials === undefined) {
    return { credit: null, error: resolved.reason ?? '没有可用的网页会话' }
  }
  const url = `https://www.doubao.com/alice/commerce/sale/subscription/overview/?${new URLSearchParams(CAMPAIGN_PARAMS).toString()}`
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: buildHeaders(resolved.credentials, { 'content-type': 'application/json' }),
      body: JSON.stringify({ product_line: 'membership' }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return { credit: null, error: `HTTP ${response.status}` }
    const body = await response.json() as {
      code?: number
      data?: { quota_balance_overview?: { total_remaining_amount?: unknown } }
    }
    if (body.code !== 0) return { credit: null, error: `业务码 ${String(body.code)}` }
    const raw = body.data?.quota_balance_overview?.total_remaining_amount
    const credit = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.replace(/[^0-9.-]/g, '')) : NaN
    if (!Number.isFinite(credit)) return { credit: null, error: '余额字段缺失' }
    return { credit, error: null }
  } catch (error) {
    return { credit: null, error: (error as Error).message.slice(0, 160) }
  }
}

/** Check the CLI's own login status (no cookie read). */
export function readCliAuthLoggedIn(): boolean {
  const exe = findCli()
  if (exe === undefined) return false
  try {
    const raw = execFileSync(exe, ['auth', 'status'], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
    return /登录成功|已登录|logged in|signed in/i.test(raw)
  } catch {
    return false
  }
}

/** One-shot CLI account overview: models + balance + check-in status. */
export async function readCliAccountOverview(): Promise<CliAccountOverview> {
  const catalog = readCliModelCatalog()
  const credit = await readDoubaoCredit()
  const checkin = await readDoubaoCheckin()
  return {
    models: catalog.models,
    credit: credit.credit,
    creditError: credit.error,
    cliLoggedIn: readCliAuthLoggedIn(),
    checkin,
  }
}

/**
 * Ensure today's check-in is claimed, then return the resulting view.
 * Idempotent server-side and by Beijing day: an already-claimed day is a no-op.
 */
export async function ensureDailyCheckin(): Promise<Awaited<ReturnType<typeof claimDoubaoCheckin>>> {
  const status = await readDoubaoCheckin()
  if (status.checkedInToday === true || status.day !== beijingDayKey()) return status
  return claimDoubaoCheckin()
}

/** Compact human-readable report for `doctor --cli-daily`. */
export async function formatCliDailyReport(claim = false): Promise<string> {
  const overview = await readCliAccountOverview()
  const lines: string[] = []
  lines.push(`豆包 CLI 登录：${overview.cliLoggedIn ? '已登录' : '未登录'}`)
  lines.push(`模型目录（${overview.models.length} 个）：`)
  for (const m of overview.models) {
    lines.push(`  - ${m.name}${m.isDefault ? '（默认）' : ''} [${m.id}] efforts=${m.efforts.join('/')}`)
  }
  lines.push(`账户可用积分：${overview.credit === null ? `读取失败（${overview.creditError ?? '未知'}）` : String(overview.credit)}`)
  const c = claim ? await ensureDailyCheckin() : overview.checkin
  lines.push(`每日签到（${c.day}）：${c.outcome}${c.checkedInToday === true ? '（今日已领取' + (c.rewardAmount === null ? '' : ` +${c.rewardAmount}`) + '）' : ''}${c.error === null ? '' : ' · ' + c.error}`)
  return lines.join('\n') + '\n'
}

