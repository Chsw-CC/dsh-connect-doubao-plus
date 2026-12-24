/**
 * Doubao CLI lifecycle for dsh-connect-doubao-plus: install, status, and the
 * QR-scan login the settings card drives.
 *
 * The official CLI (`@bytedance/doubao-cli`) is the dependency the ACP chat
 * transport rides. This module owns the three things the card needs around it:
 *
 *   - {@link cliStatus}      — is it installed, which version, is it logged in.
 *   - {@link installCli}     — run `npm i -g @bytedance/doubao-cli` (background,
 *                              polled), because the package is 200 MB+ and must
 *                              not block the route that started it.
 *   - {@link startCliLogin} / {@link pollCliLogin} / {@link cancelCliLogin} —
 *                              drive `doubao login --qr=png`, which prints a
 *                              temporary QR image path when logged out and
 *                              `登录成功` when already signed in.
 *
 * Security: nothing here reads or stores cookies. The CLI owns its own session;
 * the card only ever sees an install status, a version string, a login boolean,
 * and a QR image (a one-time scan token Doubao issues, not a credential).
 *
 * @module dsh-connect-doubao-plus/cli
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { findCli } from './doubao-acp.ts'

/** The npm package the card installs on demand. */
export const DOUBAO_CLI_PACKAGE = '@bytedance/doubao-cli'

/** A short human label for the current platform, e.g. "Windows x64". */
export function cliPlatformLabel(): string {
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : process.arch
  if (process.platform === 'win32') return `Windows ${arch}`
  if (process.platform === 'darwin') return `macOS ${arch}`
  return `Linux ${arch}`
}

/**
 * Platform-aware install guidance for the Doubao CLI.
 *
 * The upstream CLI ships prebuilt runtimes for Windows x64, Linux x64 and
 * Apple Silicon Mac only; Intel Mac and Linux arm64 have no prebuilt runtime
 * (the official installer also assumes a system `tar.exe` on Windows, which a
 * trimmed system may lack). This surfaces the npm command plus the manual
 * fallback and the architecture caveat so the card / doctor can explain a
 * failure instead of leaving the user guessing.
 */
export function cliInstallHint(): string {
  const lines: string[] = [`npm i -g ${DOUBAO_CLI_PACKAGE}`, 'doubao login']
  const arch = process.arch
  if ((process.platform === 'darwin' && arch === 'x64') || (process.platform === 'linux' && arch === 'arm')) {
    lines.push(`注意：当前平台（${cliPlatformLabel()}）暂无官方预构建运行时；如安装失败，可在受支持的平台（Windows x64 / Linux x64 / Apple Silicon Mac）使用，或联系上游获取构建。`)
  }
  if (process.platform === 'win32') {
    lines.push('若 Windows 报「解压 ZIP 需要 tar.exe」：确认 C:\\Windows\\System32\\tar.exe 存在，或手动下载解压到 %LOCALAPPDATA%\\doubao_cli\\app\\current\\。')
  }
  return lines.join('\n')
}

export interface CliStatusView {
  ok: boolean
  installed: boolean
  /** `doubao --version` first line, when installed. */
  version: string | null
  /** True when `doubao auth status` reports a verified session. */
  loggedIn: boolean
  /** Account user id from `doubao auth status`, when logged in. */
  userId: string | null
  detail: string | null
}

export interface CliInstallView {
  ok: boolean
  /** 'idle' | 'installing' | 'done' | 'error'. */
  state: 'idle' | 'installing' | 'done' | 'error'
  /** Tail of the npm output while installing / on error. */
  log: string
  installed: boolean
  version: string | null
  error: string | null
}

export interface CliLoginView {
  ok: boolean
  /** True when the CLI already holds a verified session (no QR shown). */
  alreadyLoggedIn: boolean
  /** Base64 PNG of the login QR, when a scan is pending. */
  qrImageBase64: string | null
  /** True once `doubao auth status` flips to logged-in. */
  loggedIn: boolean
  detail: string | null
}

/** Resolve the npm executable (npm.cmd on Windows). */
function npmCommand(): { cmd: string; prefix: string[] } {
  if (process.platform === 'win32') {
    // npm is a .cmd shim on Windows; spawn it through cmd.exe /c so the shell
    // resolves PATH the same way a terminal would.
    return { cmd: 'cmd.exe', prefix: ['/c', 'npm'] }
  }
  return { cmd: 'npm', prefix: [] }
}

/**
 * Install args per the official agent-install doc: pin the npm official
 * registry (a local mirror or a scope-redirect can serve a stale/incomplete
 * package) and install the default latest channel. The postinstall downloads
 * the platform-native runtime and needs npm install scripts enabled, which is
 * the default.
 */
export function npmInstallArgs(): string[] {
  return ['install', '-g', DOUBAO_CLI_PACKAGE, '--registry=https://registry.npmjs.org/']
}

/**
 * Where `npm i -g` puts global launchers — the npm global bin dir. Per the
 * npm default layout: %APPDATA%\npm on Windows (per-user, no elevation
 * needed); the node prefix bin on macOS/Linux (/usr/local/bin when npm owns
 * the prefix — that one needs admin; nvm/homebrew-managed prefixes do not).
 * The Doubao CLI binary itself lands under `<prefix>/doubao_cli/app/current/`
 * or the launcher resolves it; either way `findCli` probes these dirs.
 */
export function npmGlobalBinDir(): string | undefined {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA
    return appData !== undefined && appData !== '' ? join(appData, 'npm') : undefined
  }
  const prefix = process.env.npm_config_prefix ?? process.env.NVM_BIN ?? '/usr/local'
  return prefix === '/usr/local' ? '/usr/local/bin' : join(prefix, 'bin')
}

/**
 * Whether `npm i -g` into the default global location needs elevation.
 * Windows: never (per-user %APPDATA%\npm). macOS/Linux: only when npm's
 * prefix is system-owned (/usr/local or /usr) and not user-writable.
 */
export function npmGlobalNeedsElevation(): boolean {
  if (process.platform === 'win32') return false
  const bin = npmGlobalBinDir()
  if (bin === undefined) return true
  try {
    // A directory the current user cannot create files in needs sudo.
    const probe = join(bin, `.dsh-write-probe-${process.pid}`)
    const fs = require('node:fs') as typeof import('node:fs')
    fs.writeFileSync(probe, '')
    fs.unlinkSync(probe)
    return false
  } catch {
    return true
  }
}

function runVersion(exe: string): string | null {
  try {
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process')
    const out = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    const line = out.trim().split('\n')[0] ?? ''
    return line === '' ? null : line
  } catch {
    return null
  }
}

/** Run `doubao auth status` and report whether a verified session exists. */
function authStatus(exe: string): { loggedIn: boolean; userId: string | null; raw: string } {
  try {
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process')
    const out = execFileSync(exe, ['auth', 'status'], { encoding: 'utf8', timeout: 20_000, windowsHide: true })
    const loggedIn = out.includes('登录成功') || /logged in|authenticated/i.test(out)
    const userIdMatch = /用户 ID[：:]\s*(\d+)/.exec(out) ?? /user id[：:]\s*(\d+)/i.exec(out)
    return { loggedIn, userId: userIdMatch?.[1] ?? null, raw: out.trim() }
  } catch {
    return { loggedIn: false, userId: null, raw: '' }
  }
}

/**
 * Preflight before spawning npm, mirroring the official agent-install doc's
 * checks: a supported platform/arch (win32-x64, darwin-arm64, linux-x64) and
 * an executable npm. Returns an error message, or null when OK.
 *
 * Elevation is deliberately NOT requested: the npm default global location is
 * per-user on Windows and nvm/user-owned prefixes need no admin either; when
 * the bin dir is system-owned (macOS/Linux /usr/local) the error says so and
 * points at the agent-install doc instead of silently elevating.
 */
export function npmInstallPreflight(): string | null {
  const nodeMajor = Number(process.versions.node.split('.')[0])
  if (!Number.isFinite(nodeMajor) || nodeMajor < 18) {
    return `Node.js 版本过低（${process.versions.node}），豆包 CLI 需要 >= 18。`
  }
  const supported = (process.platform === 'win32' && process.arch === 'x64')
    || (process.platform === 'darwin' && process.arch === 'arm64')
    || (process.platform === 'linux' && process.arch === 'x64')
  if (!supported) {
    return `不支持的平台组合：${cliPlatformLabel()}（官方仅提供 Windows x64 / macOS ARM64 / Linux x64 的预构建运行时）。`
  }
  if (npmGlobalNeedsElevation()) {
    return `npm 全局目录（${npmGlobalBinDir() ?? '未知'}）需要管理员权限写入。请用管理员终端执行 npm i -g，或改用 nvm 等用户级 Node，详见豆包 CLI 官方安装文档。`
  }
  return null
}

/** Installed? version? logged in? — one cheap probe the card polls. */
export function cliStatus(explicitExe?: string): CliStatusView {
  const exe = findCli(explicitExe)
  if (exe === undefined) {
    return { ok: true, installed: false, version: null, loggedIn: false, userId: null, detail: `未检测到豆包 CLI（${DOUBAO_CLI_PACKAGE}）` }
  }
  const version = runVersion(exe)
  const auth = authStatus(exe)
  return {
    ok: true,
    installed: true,
    version,
    loggedIn: auth.loggedIn,
    userId: auth.userId,
    detail: auth.loggedIn ? null : 'CLI 已安装但尚未登录',
  }
}

/** Run `doubao logout` to sign the CLI out (stops its running tasks). */
export function cliLogout(): { ok: boolean; detail: string | null } {
  const exe = findCli()
  if (exe === undefined) {
    return { ok: false, detail: `未检测到豆包 CLI（${DOUBAO_CLI_PACKAGE}）` }
  }
  try {
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process')
    execFileSync(exe, ['logout'], { encoding: 'utf8', timeout: 30_000, windowsHide: true })
    // Stop any pending QR login too, so a stale scan can't re-authenticate.
    cancelCliLogin()
    return { ok: true, detail: null }
  } catch (error) {
    return { ok: false, detail: (error as Error)?.message ?? 'logout failed' }
  }
}

/* ------------------------------------------------------------------ *
 * Install (background, polled)
 * ------------------------------------------------------------------ */

let installProc: ChildProcess | null = null
let installState: CliInstallView = { ok: true, state: 'idle', log: '', installed: false, version: null, error: null }

/** Current install progress (the card polls this while state === 'installing'). */
export function cliInstallStatus(): CliInstallView {
  const installed = findCli() !== undefined
  return { ...installState, installed, version: installed ? runVersion(findCli() as string) : null }
}

/**
 * Kick off `npm i -g @bytedance/doubao-cli` in the background. Returns
 * immediately; the card polls {@link cliInstallStatus} for progress. A second
 * call while one is running joins the existing install instead of spawning a
 * second npm (which would fight over the global prefix).
 */
export function installCli(): CliInstallView {
  if (installProc !== null) {
    return { ...installState, state: 'installing' }
  }
  const { cmd, prefix } = npmCommand()
  // Preflight per the official install doc: node >= 18 + a supported
  // platform/arch, and the registry actually reachable from this npm config.
  const preflight = npmInstallPreflight()
  if (preflight !== null) {
    installState = { ok: false, state: 'error', log: '', installed: false, version: null, error: preflight }
    return installState
  }
  installState = { ok: true, state: 'installing', log: '', installed: false, version: null, error: null }
  let child: ChildProcess
  try {
    child = spawn(cmd, [...prefix, ...npmInstallArgs()], {
      windowsHide: true,
      env: process.env,
    })
  } catch (error) {
    installState = { ok: false, state: 'error', log: '', installed: false, version: null, error: (error as Error).message }
    return installState
  }
  installProc = child
  const appendLog = (chunk: string): void => {
    installState.log = (installState.log + chunk).slice(-4000)
  }
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (c: string) => appendLog(c))
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (c: string) => appendLog(c))
  child.on('error', (error) => {
    installProc = null
    installState = { ok: false, state: 'error', log: installState.log, installed: false, version: null, error: error.message }
  })
  child.on('exit', (code) => {
    installProc = null
    const installed = findCli() !== undefined
    if (code === 0 && installed) {
      installState = { ok: true, state: 'done', log: installState.log, installed, version: runVersion(findCli() as string), error: null }
    } else {
      installState = {
        ok: false,
        state: 'error',
        log: installState.log,
        installed,
        version: installed ? runVersion(findCli() as string) : null,
        error: code === 0
          ? '安装完成但未检测到 CLI 可执行文件'
          : installState.log.includes('EACCES') || installState.log.includes('EPERM')
            ? `npm install 退出码 ${code}：全局目录需要管理员权限。${npmGlobalNeedsElevation() ? '请用管理员终端执行安装，详见面板提示。' : ''}`
            : `npm install 退出码 ${code}`,
      }
    }
  })
  return { ...installState, state: 'installing' }
}

/* ------------------------------------------------------------------ *
 * QR-scan login (background process, polled)
 * ------------------------------------------------------------------ */

let loginProc: ChildProcess | null = null
let loginQrBase64: string | null = null
let loginDone = false

function stopLoginProc(): void {
  if (loginProc !== null) {
    try { loginProc.kill() } catch { /* already gone */ }
    loginProc = null
  }
}

/**
 * Begin a CLI login. If the CLI already holds a session, reports
 * `alreadyLoggedIn` and starts nothing. Otherwise spawns
 * `doubao login --qr=png`, captures the temporary QR image path it prints, reads
 * that image into base64 (the CLI deletes the file once the flow ends, so the
 * card must get a copy now), and leaves the process running until the scan
 * lands. The card polls {@link pollCliLogin} for completion.
 */
export function startCliLogin(explicitExe?: string): CliLoginView {
  const exe = findCli(explicitExe)
  if (exe === undefined) {
    return { ok: false, alreadyLoggedIn: false, qrImageBase64: null, loggedIn: false, detail: `未检测到豆包 CLI，请先安装（${DOUBAO_CLI_PACKAGE}）` }
  }
  const auth = authStatus(exe)
  if (auth.loggedIn) {
    return { ok: true, alreadyLoggedIn: true, qrImageBase64: null, loggedIn: true, detail: null }
  }
  // One scan at a time: a second call joins the running login.
  if (loginProc !== null && !loginDone) {
    return {
      ok: true,
      alreadyLoggedIn: false,
      qrImageBase64: loginQrBase64,
      loggedIn: false,
      detail: loginQrBase64 === null ? '正在生成二维码…' : null,
    }
  }
  loginDone = false
  loginQrBase64 = null
  let child: ChildProcess
  try {
    child = spawn(exe, ['login', '--qr=png'], { windowsHide: true, env: process.env })
  } catch (error) {
    return { ok: false, alreadyLoggedIn: false, qrImageBase64: null, loggedIn: false, detail: (error as Error).message }
  }
  loginProc = child
  let buffer = ''
  const tryReadQr = (): void => {
    if (loginQrBase64 !== null) return
    // The CLI prints the temp QR image path; grab the first .png-looking path.
    const match = /([A-Za-z]:\\[^\r\n]*?\.png|\/[^\r\n]*?\.png)/.exec(buffer)
    const path = match?.[1]
    if (path !== undefined) {
      try {
        if (existsSync(path)) {
          loginQrBase64 = readFileSync(path).toString('base64')
        }
      } catch { /* the file may be cleaned up already; polling will report */ }
    }
  }
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (c: string) => { buffer += c; tryReadQr() })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (c: string) => { buffer += c; tryReadQr() })
  child.on('exit', () => {
    // The flow ended (scanned, expired, or errored). Polling decides the outcome.
    loginProc = null
  })
  // Give the CLI a moment to print the path, then read once more.
  const timer = setTimeout(tryReadQr, 1500)
  timer.unref?.()
  return {
    ok: true,
    alreadyLoggedIn: false,
    qrImageBase64: loginQrBase64,
    loggedIn: false,
    detail: loginQrBase64 === null ? '正在生成二维码…' : null,
  }
}

/** Poll the login: has `doubao auth status` flipped to logged-in? */
export function pollCliLogin(explicitExe?: string): CliLoginView {
  const exe = findCli(explicitExe)
  if (exe === undefined) {
    return { ok: false, alreadyLoggedIn: false, qrImageBase64: null, loggedIn: false, detail: `未检测到豆包 CLI` }
  }
  const auth = authStatus(exe)
  if (auth.loggedIn) {
    loginDone = true
    stopLoginProc()
    loginQrBase64 = null
    return { ok: true, alreadyLoggedIn: false, qrImageBase64: null, loggedIn: true, detail: null }
  }
  return {
    ok: true,
    alreadyLoggedIn: false,
    qrImageBase64: loginQrBase64,
    loggedIn: false,
    detail: loginDone ? '登录未完成，请重新扫码' : '等待扫码…',
  }
}

/** Abort a pending login scan. */
export function cancelCliLogin(): void {
  stopLoginProc()
  loginQrBase64 = null
  loginDone = false
}
