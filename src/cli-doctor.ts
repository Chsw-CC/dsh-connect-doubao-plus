#!/usr/bin/env node
/**
 * `doctor` — verify the whole stack end to end without spending inference quota.
 *
 *   node lib/cli-doctor.js
 *   node lib/cli-doctor.js --json
 *   node lib/cli-doctor.js --restore-login   put a revoked session back
 *
 * A session the server refused is quarantined (renamed `*.dead`) rather than
 * deleted, because a single 401 does not prove the login is gone: a proxy, a
 * risk-control false positive, or another account overwriting the jar all
 * produce one. `--restore-login` is the human reading that decides otherwise.
 *
 * Checks, each reported independently so one failure does not hide the rest:
 *
 *   1. credentials  the Doubao profile is found and the cookie jar decrypts
 *   2. account      the server accepts that session
 *   3. pi-ai        the resolved peer version is inside the supported range
 *   4. provider     the plugin assembles: shim binds a loopback port, the
 *                   adapter builds, the catalog and quota route respond
 *   5. quota        both consumption windows are readable
 *
 * NOTHING here sends an inference request, so it is safe to run repeatedly.
 * Credentials are never printed: only counts, names and booleans.
 */
import {
  loadDoubaoCredentials,
  describeProfileLocation,
  CORE_AUTH_COOKIE_NAMES,
  REQUIRED_COOKIE_NAMES,
  listDoubaoProfiles,
  PROFILE_ENV,
  hasQuarantinedBrowserCredentials,
  restoreBrowserCredentials,
} from './doubao-auth.ts'
import { installAccountProvider } from './doubao-accounts.ts'
import { probeAccount, clearRiskCircuit, classifyDoubaoFailure, listProjects, DoubaoUpstreamError } from './doubao-upstream.ts'
import { fetchQuota, findWindow, formatDuration, millisUntilReset, quotaAmounts, quotaResetPhrase } from './doubao-quota.ts'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { browserRelayAvailable, openOfficialChat } from './doubao-browser-relay.ts'
import {
  desktopBridgeStatus,
  openDesktopWindow,
  describeDesktopTaskList,
  tidyDesktopConversations,
  DESKTOP_TIDY_PROJECT,
  closeDesktopBridgePage,
  setDesktopBridgeEnabled,
} from './doubao-desktop.ts'
import { homeDir } from './doubao-profile.ts'
import { tidyCliSessions } from './doubao-cli-tidy.ts'
import { formatCliDailyReport } from './doubao-cli-info.ts'
import { captureBrowserFingerprint, readBrowserFingerprint, writeBrowserFingerprint } from './doubao-auth-browser.ts'
import { createDoubaoShim } from './doubao-shim.ts'
import { projectIdOf, projectNameOf } from './doubao-config-values.ts'
import { readStoredSettings } from './doubao-store.ts'
import {
  DOUBAO_MODELS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  discoverDoubaoModels,
} from './doubao-catalog.ts'
import { doubaoQuotaView, DOUBAO_QUOTA_PATH } from './doubao-status.ts'
import { discoverAllCachedModels, liveModels, refreshDiscovery } from './doubao-discovery.ts'
import { gatewayConfig, gatewayEnabled, gatewayListModels, gatewayProbe } from './doubao-gateway.ts'
import {
  PI_AI_VERSION_RANGE,
  isSupportedPiAiVersion,
  resolvedPiAiVersion,
  unsupportedPiAiVersionMessage,
} from './pi-ai-version.ts'

export type CheckStatus = 'ok' | 'fail' | 'skip'

export interface DoctorCheck {
  name: string
  status: CheckStatus
  detail: string
  data?: Record<string, unknown>
}

export interface DoctorReport {
  ok: boolean
  plugin: string
  checks: DoctorCheck[]
}

/** The doctor's `pi-ai` check for a resolved (or unreadable) peer version. */
export function piAiVersionCheck(version: string | undefined): DoctorCheck {
  if (version === undefined) {
    return {
      name: 'pi-ai',
      status: 'fail',
      detail: `resolved @earendil-works/pi-ai, but its version could not be read; expected ${PI_AI_VERSION_RANGE}`,
    }
  }
  return isSupportedPiAiVersion(version)
    ? {
        name: 'pi-ai',
        status: 'ok',
        detail: `resolved @earendil-works/pi-ai@${version} (supported range ${PI_AI_VERSION_RANGE})`,
      }
    : {
        name: 'pi-ai',
        status: 'fail',
        detail: unsupportedPiAiVersionMessage(version),
      }
}

/**
 * Which peer dependency a check needs, absent?
 *
 * Resolution goes through `import.meta.resolve` rather than `require.resolve`:
 * pi-ai and the dsh-* packages are ESM-only with an `exports` map that carries
 * no `require` condition, so `require.resolve` reports them missing even when
 * they are installed and perfectly loadable.
 */
function missingPeer(name: string): boolean {
  try {
    import.meta.resolve(name)
    return false
  } catch {
    return true
  }
}

interface PiAiDoctorState {
  missing: boolean
  version: string | undefined
  supported: boolean
}

/**
 * Add the pi-ai check to a report before it branches into direct/gateway mode.
 * A missing peer is the normal state outside the Harness host; keep it as a
 * skip (no pi-ai check) rather than turning an unsupported standalone run into
 * a failure.
 */
function appendPiAiCheck(checks: DoctorCheck[]): PiAiDoctorState {
  if (missingPeer('@earendil-works/pi-ai')) {
    return { missing: true, version: undefined, supported: false }
  }
  const version = resolvedPiAiVersion()
  checks.push(piAiVersionCheck(version))
  return {
    missing: false,
    version,
    supported: version !== undefined && isSupportedPiAiVersion(version),
  }
}

/**
 * Gateway-mode doctor: the plugin's reverse-proxy egress is now doubao-gw, so the
 * account/session/fingerprint checks of the direct path are replaced by gateway
 * reachability, API-key validity, model menu and read-only quota.
 */
async function runGatewayDoctor(checks: DoctorCheck[]): Promise<DoctorReport> {
  const cfg = gatewayConfig()
  const probe = await gatewayProbe()
  checks.push({
    name: 'gateway',
    status: probe.ok ? 'ok' : 'fail',
    detail: probe.detail,
    data: { url: cfg.url, apiKeyConfigured: cfg.apiKey !== '' },
  })
  if (probe.ok) {
    const listed = await gatewayListModels()
    if (!Array.isArray(listed)) {
      checks.push({ name: 'models', status: 'fail', detail: listed.error })
    } else {
      const presets = listed.filter((m) => m.alias !== true)
      const work = presets.filter((m) => m.mode === 'work' || m.mode_id === '3').length
      checks.push({
        name: 'models',
        status: presets.length > 0 ? 'ok' : 'fail',
        detail: `${presets.length} models via doubao-gw (${work} 工作 / ${presets.length - work} 对话)`,
      })
    }
    const quota = await fetchQuota({ force: true })
    checks.push(quota.error === undefined
      ? { name: 'quota', status: 'ok', detail: `plan ${quota.plan ?? '—'}, ${quota.windows.length} windows via doubao-gw` }
      : { name: 'quota', status: 'fail', detail: quota.error })
  }
  return { ok: checks.every((c) => c.status !== 'fail'), plugin: 'dsh-connect-doubao-plus', checks }
}

/** Run every check. Never throws: a failed check is data, not a crash. */
export async function runDoctor(): Promise<DoctorReport> {
  const checks: DoctorCheck[] = []
  const piAi = appendPiAiCheck(checks)
  if (gatewayEnabled()) return runGatewayDoctor(checks)

  // ---- 1. credentials -------------------------------------------------
  // The session comes from the browser sign-in, so a missing Doubao profile is
  // NOT a credential failure — it only means the desktop app is not installed,
  // which this source does not need. Reporting it as a failure would tell a
  // perfectly working browser-only install to go fix something unrelated.
  //
  // The profile list is still collected: model discovery reads it, so "which
  // copy did it find" stays the first question a bug report has to answer.
  const profiles = listDoubaoProfiles()
  installAccountProvider()
  const credentials = loadDoubaoCredentials()
  if (!credentials.ok) {
    checks.push({ name: 'credentials', status: 'fail', detail: credentials.reason ?? 'unavailable' })
  } else {
    const present = REQUIRED_COOKIE_NAMES.filter((name) => credentials.pairs.get(name))
    const coreMissing = CORE_AUTH_COOKIE_NAMES.filter((name) => !credentials.pairs.get(name))
    checks.push({
      name: 'credentials',
      status: coreMissing.length === 0 ? 'ok' : 'fail',
      detail: `${credentials.pairs.size} cookies in the sealed browser session; ${present.length}/${REQUIRED_COOKIE_NAMES.length} session cookies present`,
      // Names and counts only — never values.
      data: {
        source: 'browser (sealed session file)',
        // Absent here is informational, not a fault: see the comment above.
        profile: profiles.length > 0 ? describeProfileLocation() : 'no Doubao app profile (not needed)',
        candidates: profiles.map((entry) => `${entry.dir} (via ${entry.source})`),
        cookieCount: credentials.pairs.size,
      },
    })
  }

  // ---- 2. identity ----------------------------------------------------
  // The session is a WEB session (QR login), so the requests must present the
  // web identity. Without a captured fingerprint the client falls back to the
  // desktop one — the exact mismatch that invites 710022004.
  if (!credentials.ok) {
    checks.push({ name: 'identity', status: 'skip', detail: 'no credentials' })
  } else {
    const fingerprint = readBrowserFingerprint()
    if (fingerprint === undefined) {
      checks.push({
        name: 'identity',
        status: 'fail',
        detail: '还没有网页身份，直连会以桌面端身份发请求（容易触发 710022004）；运行 dsh-connect-doubao-plus-doctor --fingerprint',
      })
    } else if (/SamanthaDoubao/i.test(fingerprint.userAgent)) {
      checks.push({
        name: 'identity',
        status: 'fail',
        detail: '记录的仍是桌面端身份（UA 带 SamanthaDoubao）；重新运行 dsh-connect-doubao-plus-doctor --fingerprint',
      })
    } else {
      checks.push({
        name: 'identity',
        status: 'ok',
        detail: `网页身份已对齐；aid=${fingerprint.query.aid ?? '?'}，UA 无桌面端后缀`,
        data: { aid: fingerprint.query.aid ?? null, params: Object.keys(fingerprint.query).length },
      })
    }
  }

  // ---- 3. account -----------------------------------------------------
  if (!credentials.ok) {
    checks.push({ name: 'account', status: 'skip', detail: 'no credentials' })
  } else {
    const account = await probeAccount(credentials)
    checks.push({
      name: 'account',
      status: account.ok ? 'ok' : 'fail',
      detail: account.ok ? 'Doubao accepted the session' : `session rejected: ${account.detail}`,
    })
  }

  // ---- 4. provider assembly -------------------------------------------
  //
  // The adapter is loaded with a DYNAMIC import, and that is load-bearing: it is
  // the only module here that imports `@earendil-works/pi-ai`, a peer dependency
  // supplied by the Harness host and therefore absent from a plugin's own
  // `node_modules`. A static import made this file unevaluatable outside the
  // host — running `node lib/cli-doctor.js` from the installed profile died with
  // `ERR_MODULE_NOT_FOUND: @earendil-works/pi-ai` before ONE check could run,
  // which is exactly where a user goes when something is wrong.
  const piAiMissing = piAi.missing
  const piAiVersion = piAi.version
  const piAiSupported = piAi.supported
  const needsPiAi = piAiMissing ||
    missingPeer('@deepseek-ai/dsh-llm-pi-ai') ||
    missingPeer('@deepseek-ai/dsh-llm')
  if (needsPiAi) {
    checks.push({
      name: 'provider',
      status: 'skip',
      detail: 'peer dependencies (@earendil-works/pi-ai, @deepseek-ai/dsh-llm-pi-ai) are not resolvable here, so the adapter cannot be built in this process. '
        + 'That is expected when running this file OUTSIDE the Harness host (a plugin is not shipped its peer dependencies); '
        + 'inside the host the same check runs normally. Everything above and below this line still works.',
    })
  } else if (!piAiSupported) {
    checks.push({
      name: 'provider',
      status: 'skip',
      detail: piAiVersion === undefined
        ? 'skipped: the resolved @earendil-works/pi-ai version could not be determined.'
        : `skipped: resolved @earendil-works/pi-ai@${piAiVersion} is outside the supported range; fix the pi-ai installation first.`,
    })
  } else {
    try {
      const shim = createDoubaoShim()
      try {
        const base = await shim.baseUrl()
        const { createDoubaoAdapter } = await import('./doubao-adapter.ts')
        const { adapter, invalidate } = createDoubaoAdapter({ shim })
        invalidate()

        // Exercise the shim's own guards, both directions:
        //  * the REAL secret reaches /healthz (the loopback surface is live);
        //  * a WRONG secret is refused (the surface is locked down).
        // Both stay inside the shim — no upstream traffic either way.
        const authed = { Authorization: `Bearer ${shim.token()}` }
        const health = await fetch(`${base}/healthz`, { headers: authed })
        const unauthorized = await fetch(`${base}/healthz`, {
          headers: { Authorization: 'Bearer wrong-secret' },
        })
        const models = discoverDoubaoModels()

        checks.push({
          name: 'provider',
          status: health.ok && unauthorized.status === 401 ? 'ok' : 'fail',
          detail: `shim bound ${base.replace(/:\d+$/, ':<port>')}; authed health=${health.status}; bad bearer=${unauthorized.status}; adapter constructed=${adapter !== undefined}`,
          data: {
            provider: DOUBAO_PROVIDER,
            displayName: DOUBAO_PROVIDER_DISPLAY_NAME,
            modelCount: models.length,
            modelIds: models.map((model) => model.id),
            catalogSize: DOUBAO_MODELS.length,
            quotaRoute: DOUBAO_QUOTA_PATH,
            bearerGuard: unauthorized.status === 401,
          },
        })
      } finally {
        await shim.close()
      }
    } catch (error: unknown) {
      checks.push({ name: 'provider', status: 'fail', detail: (error as Error).message })
    }
  }

  // ---- 5. quota -------------------------------------------------------
  if (!credentials.ok) {
    checks.push({ name: 'quota', status: 'skip', detail: 'no credentials' })
  } else {
    const quota = await fetchQuota({ force: true })
    const describeWindow = (window: ReturnType<typeof findWindow>): string => {
      if (window === undefined) return 'not offered'
      return `${window.usedPercent}% used, ${quotaResetPhrase(window)}`
    }
    const describeGrant = (window: ReturnType<typeof findWindow>): string => {
      if (window === undefined) return 'none'
      return `${window.label ?? 'bonus'} ${quotaAmounts(window)}, ${formatDuration(millisUntilReset(window))} to expiry`
    }
    const monthly = findWindow(quota, 'monthly')
    const grant = findWindow(quota, 'incentive')
    const view = await doubaoQuotaView()
    checks.push({
      name: 'quota',
      // A plan that does not report a monthly window (yet) is healthy — the
      // account shape is not a plugin failure, and reporting it as one sent
      // the reader hunting for a bug in the mapping.
      status: quota.error === undefined ? 'ok' : 'fail',
      detail:
        quota.error ??
        `${quota.plan ?? 'unknown plan'}; monthly=${describeWindow(monthly)}; bonus=${describeGrant(grant)}`,
      data: {
        plan: quota.plan ?? null,
        exhausted: quota.exhausted,
        monthlyPercent: monthly?.usedPercent ?? null,
        grantPercent: grant?.usedPercent ?? null,
        grantUsedAmount: grant?.usedAmount ?? null,
        grantTotalAmount: grant?.totalAmount ?? null,
        viewHasNoSecrets: !JSON.stringify(view).match(/sessionid|sid_tt|msToken|odin_tt|ttwid|passport_csrf/i),
      },
    })
  }

  // ---- 5. model discovery ----------------------------------------------
  //
  // The catalog is discovered from the client's own cache. This reports whether
  // that worked or whether we are riding the static fallback — the difference
  // between "new Doubao models show up by themselves" and "they silently don't,
  // and nobody notices until a user asks where Pro went".
  const cached = discoverAllCachedModels()
  // Read the live menu over HTTP before reporting. A browser-only install has no
  // desktop cache at all, so `liveModels()` alone printed "读不到客户端缓存，回落
  // 到内置清单（6 个）" while the account actually offered 19 models (DeepSeek,
  // GLM, Kimi and Qwen included). A failed fetch keeps the cached-or-static view
  // and never fails this check.
  let offered = liveModels()
  try {
    // A diagnostic must test the endpoint itself, not a menu cached seconds ago.
    offered = await refreshDiscovery({ force: true })
  } catch { /* offline: keep the cached/static view */ }
  const thirdParty = offered.filter((model) => !DOUBAO_MODELS.some((known) => known.id === model.id))
  const source = cached.length > 0 ? 'client-cache' : thirdParty.length > 0 ? 'http-discovery' : 'static-fallback'
  checks.push({
    name: 'models',
    status: offered.length > 0 ? 'ok' : 'fail',
    detail: cached.length > 0
      ? `客户端缓存 ${cached.length} 个模型，开放 ${offered.length} 个（含第三方 ${thirdParty.length} 个）`
      : source === 'http-discovery'
        ? `在线发现 ${offered.length} 个模型（含第三方 ${thirdParty.length} 个）`
        : `在线菜单不可用，回落到内置清单（${offered.length} 个）`,
    data: {
      source,
      cached: cached.map((entry) => `${entry.key}=${entry.name}${entry.taskOnly ? '[工作任务]' : ''}`),
      offered: offered.map((model) => `${model.id}=${model.name}`),
    },
  })

  // ---- 6. project ------------------------------------------------------
  // 「项目」是设置项，不是账号能力：未配置就跳过，配置了才核对 id 存在，
  // 因为项目解析失败只会让新会话落在「最近」，不会影响聊天本身。
  const settings = readStoredSettings()
  const projectId = projectIdOf(settings)
  const projectName = projectNameOf(settings)
  if (projectId === undefined && projectName === undefined) {
    checks.push({ name: 'project', status: 'skip', detail: '未配置项目：新会话不会进入「项目」（projectId / projectName / DSH_DOUBAO_PROJECT_ID / DSH_DOUBAO_PROJECT_NAME）' })
  } else if (!credentials.ok) {
    checks.push({ name: 'project', status: 'skip', detail: 'no credentials' })
  } else {
    try {
      // 体检只读：按名字查，不做「找不到就建」——建项目是写操作，留给第一轮对话。
      const projects = await listProjects(credentials)
      const byId = projectId === undefined ? undefined : projects.find((project) => project.projectId === projectId)
      const byName = projectName === undefined ? undefined : projects.find((project) => project.name === projectName)
      const target = byId ?? byName
      if (target !== undefined) {
        checks.push({
          name: 'project',
          status: 'ok',
          detail: `新会话将建在「${target.name}」(${target.projectId})，当前 ${target.conversationCount} 个会话`,
          data: { configured: projectId ?? projectName, name: target.name, projectId: target.projectId, conversationCount: target.conversationCount },
        })
      } else {
        checks.push({
          name: 'project',
          status: projectId === undefined ? 'skip' : 'fail',
          // 只配名字时「还没建」是正常状态：第一轮对话会建。
          detail: projectId === undefined
            ? `项目「${String(projectName)}」还不存在：第一轮对话会新建，或先在豆包侧栏手动创建`
            : `项目 ${projectId} 不在账号的项目列表中`,
          data: { configured: projectId ?? projectName, projects: projects.length },
        })
      }
    } catch (error) {
      checks.push({ name: 'project', status: 'fail', detail: `项目接口不可用：${(error as Error).message}` })
    }
  }

  return {
    ok: reportOk(checks),
    plugin: 'dsh-connect-doubao-plus',
    checks,
  }
}

/**
 * Whether a report counts as a pass.
 *
 * A `skip` is NOT a failure, and that distinction is the point of having one:
 * every skip in this file is caused by something already reported as a `fail`
 * right above it (no credentials -> identity / account / quota skip), except the
 * provider check, which skips when the peer dependencies cannot be resolved —
 * the normal state OUTSIDE the Harness host. Treating skip as failure made
 * `doctor` exit 1 and print "some checks did not pass" on a machine where every
 * runnable check was green, which teaches the user to distrust the one command
 * that is supposed to be trustworthy.
 */
export function reportOk(checks: ReadonlyArray<{ status: CheckStatus }>): boolean {
  return checks.every((check) => check.status !== 'fail')
}

function renderText(report: DoctorReport): string {
  const mark: Record<CheckStatus, string> = { ok: '[ ok ]', fail: '[FAIL]', skip: '[skip]' }
  const lines = [`dsh-connect-doubao-plus doctor`, '']
  for (const check of report.checks) {
    lines.push(`${mark[check.status]} ${check.name.padEnd(12)} ${check.detail}`)
  }
  lines.push('')
  const skipped = report.checks.filter((check) => check.status === 'skip').length
  const skippedNote = skipped === 0 ? '' : ` (${String(skipped)} skipped — each says why)`
  lines.push(report.ok ? `all checks passed${skippedNote}` : 'some checks did not pass')
  return lines.join('\n')
}

/** Error classifier surface, exported so a future UI can reuse it. */
export { classifyDoubaoFailure, DoubaoUpstreamError }

/**
 * `--verify` / `--resume` are the human half of the risk-control story.
 *
 * The plugin will not and cannot clear a slider CAPTCHA. What it CAN do is put
 * the official page in front of the user (the same dedicated profile the relay
 * drives, signed in) and, once that human has cleared the challenge, forget the
 * local cooldown that was started by the failed turn.
 */
/** Where the relay switch lives; the module reads this same file per request. */
function relayConfigPath(): string {
  return join(homeDir(), '.dsh', 'doubao-browser-relay.json')
}

/** Merge the switch into the existing config so a port/timeout survives. */
function writeRelayEnabled(enabled: boolean): void {
  const path = relayConfigPath()
  let existing: Record<string, unknown> = {}
  try {
    existing = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch {
    // First switch: start from an empty object.
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ ...existing, enabled }, null, 2) + '\n', 'utf8')
}

async function runCli(): Promise<void> {
  const relayFlag = process.argv.indexOf('--relay')
  if (relayFlag !== -1) {
    const mode = process.argv[relayFlag + 1]
    if (mode !== 'on' && mode !== 'off' && mode !== 'desktop') {
      process.stdout.write('用法：dsh-connect-doubao-plus-doctor --relay on|off|desktop\n')
      process.exitCode = 2
      return
    }
    if (mode === 'desktop') {
      // The environment wins over the file at request time, so writing the file
      // while `DSH_DOUBAO_DESKTOP_BRIDGE=0` is set would report a switch that
      // cannot take effect — and would have already turned the page relay off.
      if (process.env.DSH_DOUBAO_DESKTOP_BRIDGE === '0') {
        process.stderr.write(
          '宿主环境里的 DSH_DOUBAO_DESKTOP_BRIDGE=0 会强制关闭桌面桥接；请先删除该变量再执行 --relay desktop。\n'
          + '本次未修改任何配置。\n',
        )
        process.exitCode = 2
        return
      }
      const path = setDesktopBridgeEnabled(true)
      writeRelayEnabled(false)
      const status = desktopBridgeStatus()
      process.stdout.write(status.available
        ? `已开启真实桌面客户端桥接：对话和生图将由豆包桌面客户端发出（已关闭官方浏览器中继）。\n配置：${path}\n先运行 dsh-connect-doubao-plus-doctor --desktop-login 在专属窗口完成一次登录。\n`
        : `已写入 ${path}，但还没找到豆包工作 / 豆包桌面客户端。请安装客户端或设置 DSH_DOUBAO_DESKTOP_APP；在此之前请求会明确报错，不会偷偷回退直连。\n`)
      return
    }
    // `=1` forces the bridge on regardless of this file, so `off`/`on` would
    // claim a switch it cannot make. Say so instead of writing a dead value.
    if (process.env.DSH_DOUBAO_DESKTOP_BRIDGE === '1') {
      process.stderr.write(
        '宿主环境里的 DSH_DOUBAO_DESKTOP_BRIDGE=1 会强制开启桌面桥接；请先删除该变量再切换回直连或官方页面。\n'
        + '本次未修改任何配置。\n',
      )
      process.exitCode = 2
      return
    }
    setDesktopBridgeEnabled(false)
    writeRelayEnabled(mode === 'on')
    if (mode === 'on' && !browserRelayAvailable()) {
      process.stdout.write(
        `已写入 ${relayConfigPath()}，但还没找到可用的浏览器配置。\n`
        + '先运行 dsh-connect-doubao-plus-doctor --verify 打开官方页面完成一次登录，之后对话才会走真实浏览器。\n',
      )
      return
    }
    process.stdout.write(mode === 'on'
      ? '已开启：对话请求改由官方页面发出（任务模式与生图仍走插件自己的通道）。\n'
      : '已关闭：对话请求回到插件直连通道。\n')
    return
  }
  if (process.argv.includes('--desktop-login')) {
    let opened: Awaited<ReturnType<typeof openDesktopWindow>>
    try {
      opened = await openDesktopWindow()
    } catch (error) {
      process.stderr.write(`打开真实桌面客户端失败：${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
      closeDesktopBridgePage()
      return
    }
    process.stdout.write(
      `已打开真实桌面客户端窗口：${opened.appPath}\n`
      + (opened.signedIn
        ? `已登录${opened.name === '' ? '' : `：${opened.name}`}。桌面桥接会复用这个专属窗口，不读取你日常的客户端 profile。\n`
        : '窗口尚未登录。请在这个独立窗口完成一次豆包登录；登录后回到 DSH 发消息即可，不需要重新扫码。\n')
      + `窗口：${opened.url}\n`,
    )
    closeDesktopBridgePage()
    return
  }
  if (process.argv.includes('--desktop-dom')) {
    // Read-only: see `describeDesktopTaskList`. Exists so task tidying can be
    // verified against the real client instead of shipped on a guessed selector.
    try {
      process.stdout.write(`${await describeDesktopTaskList()}\n`)
    } catch (error) {
      process.stderr.write(`读取桌面客户端任务列表失败：${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
    closeDesktopBridgePage()
    return
  }
  if (process.argv.includes('--cli-daily')) {
    // CLI-driven account overview: `doubao model list --json` for the model
    // catalog, the subscription overview for remaining credits, and the
    // official-page check-in state (with --claim to ensure today's grant).
    try {
      process.stdout.write(await formatCliDailyReport(process.argv.includes('--claim')))
    } catch (error: unknown) {
      process.stderr.write(`CLI 账户信息读取失败：${(error as Error).message}\n`)
      process.exitCode = 1
    }
    return
  }
  if (process.argv.includes('--cli-tidy')) {
    // Session governance for the plugin's Doubao CLI conversations: rename
    // unprefixed plugin sessions (matched by workspace cwd) to
    // `dsh-connect-doubao-plus · <title>`, optionally deleting ones older
    // than N days. Doubao's CLI cannot hide/archive conversations, so the
    // prefix is the identifier users can group and batch-manage by.
    const workspace = process.env.DSH_DOUBAO_ACP_WORKDIR?.trim() || process.cwd()
    const daysIndex = process.argv.indexOf('--cli-tidy-delete-days')
    const daysRaw = daysIndex >= 0 ? process.argv[daysIndex + 1] : undefined
    const deleteOlderDays = daysRaw !== undefined && Number.isFinite(Number(daysRaw)) && Number(daysRaw) >= 0
      ? Number(daysRaw)
      : undefined
    const dryRun = process.argv.includes('--dry-run')
    try {
      const summary = tidyCliSessions({
        workspace,
        ...(deleteOlderDays !== undefined ? { deleteOlderDays } : {}),
        dryRun,
      })
      process.stdout.write(
        `识别到本插件工作区的 CLI 会话 ${String(summary.matched)} 个\n`
        + (dryRun ? '[dry-run] ' : '')
        + `重命名 ${String(summary.renamed.length)} 个，删除 ${String(summary.deleted.length)} 个，跳过 ${String(summary.skipped)} 个\n`
        + (summary.errors.length === 0
          ? ''
          : `失败 ${String(summary.errors.length)} 个：` + summary.errors.map((e) => `${e.sessionId}（${e.error}）`).join(', ') + '\n'),
      )
    } catch (error: unknown) {
      process.stdout.write(`CLI 会话整理失败：${(error as Error).message}\n`)
    }
  }

  if (process.argv.includes('--desktop-tidy')) {
    // Bulk tidy: file every conversation still under 最近 into the project.
    // The per-turn hook only handles the conversation that turn created, so this
    // catches up conversations that existed before the hook was installed.
    try {
      const done = await tidyDesktopConversations()
      process.stdout.write(
        `已收纳 ${String(done.moved)} 个对话到项目「${DESKTOP_TIDY_PROJECT}」。\n`
        + (done.failed.length === 0
          ? ''
          : `有 ${String(done.failed.length)} 个没有移动成功（菜单结构可能变了）：${done.failed.join(', ')}\n`),
      )
      if (done.failed.length > 0) process.exitCode = 1
    } catch (error) {
      process.stderr.write(`收纳桌面客户端对话失败：${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    }
    closeDesktopBridgePage()
    return
  }
  if (process.argv.includes('--fingerprint')) {
    const captured = await captureBrowserFingerprint({
      onProgress: (line: string) => process.stdout.write(line + '\n'),
    })
    if (!captured.ok || captured.fingerprint === undefined) {
      process.stderr.write(`抓取失败：${captured.reason ?? '未知原因'}\n`)
      process.exitCode = 1
      return
    }
    const fingerprint = captured.fingerprint
    const path = writeBrowserFingerprint(fingerprint)
    const query = fingerprint.query
    // Only non-secret identity is echoed; no cookie and no signature.
    process.stdout.write(
      `已写入 ${path}\n`
      + `UA: ${fingerprint.userAgent}\n`
      + `Referer: ${fingerprint.referer}\n`
      + `身份: aid=${query.aid ?? '?'} device_platform=${query.device_platform ?? '?'} `
      + `client_platform=${query.client_platform ?? '?'}（${String(Object.keys(query).length)} 个参数）\n`
      + '重启宿主后，直连请求会改用这套身份。\n',
    )
    return
  }
  if (process.argv.includes('--verify')) {
    const url = await openOfficialChat()
    process.stdout.write(
      `已打开官方页面：${url}\n`
      + '如果页面出现滑块/人机验证，请在这一个人工浏览器里完成它（插件不会绕过）。\n'
      + '验证完成后运行：dsh-connect-doubao-plus-doctor --resume\n',
    )
    return
  }
  if (process.argv.includes('--resume')) {
    clearRiskCircuit()
    process.stdout.write('已解除插件本地的风控冷却；下一次请求会真正发往豆包。\n')
    return
  }
  if (process.argv.includes('--restore-login')) {
    if (!hasQuarantinedBrowserCredentials()) {
      process.stderr.write('没有可恢复的登录态：上次被吊销的会话不在本机。请重新扫码登录。\n')
      process.exitCode = 1
      return
    }
    const restored = restoreBrowserCredentials()
    process.stdout.write(restored
      ? '已恢复上次被吊销的登录态。如果它其实真的过期了，下一次请求仍会要求重新登录。\n'
      : '恢复失败：无法把隔离文件移回原位。请重新扫码登录。\n')
    process.exitCode = restored ? 0 : 1
    return
  }
  const json = process.argv.includes('--json')
  const report = await runDoctor()
  process.stdout.write(json ? JSON.stringify(report, null, 2) + '\n' : renderText(report) + '\n')
  process.exitCode = report.ok ? 0 : 1
}

if (process.argv[1] && /cli-doctor\.(js|ts|mjs)$/.test(process.argv[1])) {
  process.stdout.setDefaultEncoding('utf8')
  runCli().catch((error: unknown) => {
    process.stderr.write(`doctor crashed: ${(error as Error).message}\n`)
    process.exitCode = 2
  })
}
