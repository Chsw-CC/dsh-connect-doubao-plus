/**
 * Real desktop-client bridge for Doubao Plus.
 *
 * The bridge drives a dedicated profile of the installed 豆包工作 / 豆包 desktop
 * app through Chromium CDP: new 工作任务 → 云电脑 → model / effort → type the
 * prompt → read the rendered reply. It is deliberately opt-in and is NOT a
 * dependency of the default direct HTTP route.
 *
 * Adapted from magpie-community/plugins packages/doubao-work (MIT, commit
 * c172ca2): app/profile selection, the page-side selectors, and the reply-read
 * shape. This file keeps only what Plus needs for chat and image generation;
 * check-in, quota replay and model discovery stay out of the bridge. Plus still
 * owns the full transcript, account/session policy, tool emulation, image
 * download and OpenAI-compatible response shaping.
 */
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { homedir } from 'node:os'
import { join } from 'node:path'
import net from 'node:net'
import { openSocket, type SocketLike } from './doubao-auth-browser.ts'
import { homeDir } from './doubao-profile.ts'
import { quotaNoticeBackoffMs, spentNotice } from './doubao-quota-notice.ts'

const CALL_TIMEOUT_MS = 30_000
const START_TIMEOUT_MS = 45_000
const QUERY_TIMEOUT_MS = 15_000
const REPLY_TIMEOUT_MS = 180_000
const TOTAL_TIMEOUT_MS = 900_000
const MAX_PROMPT_CHARS = 900_000

export class DesktopBridgeError extends Error {
  readonly retryAfterMs: number | undefined
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'DesktopBridgeError'
    this.retryAfterMs = retryAfterMs
  }
}

interface DesktopConfig {
  enabled?: boolean
}

function configPath(): string {
  return join(homeDir(), '.dsh', 'doubao-desktop-bridge.json')
}

function readConfig(): DesktopConfig {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), 'utf8')) as DesktopConfig
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Read per request so the CLI switch takes effect without a host restart. */
export function desktopBridgeEnabled(): boolean {
  const env = process.env.DSH_DOUBAO_DESKTOP_BRIDGE
  if (env === '0') return false
  if (env === '1') return true
  return readConfig().enabled === true
}

/** Persist the opt-in switch, preserving unrelated fields. */
export function setDesktopBridgeEnabled(enabled: boolean): string {
  const path = configPath()
  mkdirSync(join(homeDir(), '.dsh'), { recursive: true })
  writeJsonAtomic(path, { ...readConfig(), enabled })
  return path
}

/**
 * Replace a shared JSON file without ever exposing a truncated one.
 *
 * Both this file and `pause.json` are read by the running host on every request.
 * A plain `writeFileSync` truncates first, so a request that lands inside that
 * window reads an empty file and concludes the bridge is off (or that no pause
 * exists) — a wrong routing decision, not a cosmetic race.
 */
function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* the rename may have consumed it */ }
    throw error
  }
}

function desktopDataDir(): string {
  return process.env.DSH_DOUBAO_DESKTOP_HOME ?? join(homeDir(), '.dsh', 'doubao-desktop-bridge')
}

/** Find the installed app. An explicit path wins; otherwise use the vendor's
 * usual per-user locations on Windows/macOS. */
export function desktopBridgeAppPath(): string | undefined {
  const explicit = process.env.DSH_DOUBAO_DESKTOP_APP
  if (explicit !== undefined && explicit.trim() !== '') {
    try { if (statSync(explicit).isFile()) return explicit } catch { return undefined }
    return undefined
  }
  const home = homedir()
  const candidates: string[] = []
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
    candidates.push(
      join(local, 'DoubaoWork', 'Application', 'app', 'DoubaoWork.exe'),
      join(local, 'Doubao', 'Application', 'app', 'Doubao.exe'),
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/DoubaoWork.app/Contents/MacOS/DoubaoWork',
      join(home, 'Applications/DoubaoWork.app/Contents/MacOS/DoubaoWork'),
      '/Applications/Doubao.app/Contents/MacOS/Doubao',
      join(home, 'Applications/Doubao.app/Contents/MacOS/Doubao'),
    )
  }
  for (const path of candidates) {
    try { if (statSync(path).isFile()) return path } catch { /* not installed here */ }
  }
  return undefined
}

/** Cheap, synchronous availability check for routing and the CLI. */
export function desktopBridgeAvailable(): boolean {
  return desktopBridgeAppPath() !== undefined
}

export function desktopBridgeStatus(): { enabled: boolean; available: boolean; appPath?: string } {
  const appPath = desktopBridgeAppPath()
  return {
    enabled: desktopBridgeEnabled(),
    available: appPath !== undefined,
    ...(appPath === undefined ? {} : { appPath }),
  }
}

/**
 * The environment override, if one is set.
 *
 * `desktopBridgeEnabled()` lets the environment win at request time, so a panel
 * toggle that only writes the file would appear to work and change nothing. The
 * card needs this value to say so instead of lying.
 */
export function desktopBridgeEnvOverride(): 'on' | 'off' | null {
  const env = process.env.DSH_DOUBAO_DESKTOP_BRIDGE
  if (env === '0') return 'off'
  if (env === '1') return 'on'
  return null
}

const abortError = (): Error => {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw signal.reason ?? abortError()
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  throwIfAborted(signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    reject(signal?.reason ?? abortError())
  }
  timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort)
    resolve()
  }, ms)
  signal?.addEventListener('abort', onAbort, { once: true })
})

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (address !== null && typeof address === 'object') resolve(address.port)
        else reject(new Error('no free port'))
      })
    })
  })
}

interface DesktopTarget {
  type?: string
  url?: string
  webSocketDebuggerUrl?: string
}

const isChatUrl = (url: string | undefined): boolean =>
  url !== undefined && /^(doubao|doubaowork|chrome):\/\/(doubao|doubaowork)-chat\/chat/.test(url)

async function listTargets(port: number): Promise<DesktopTarget[] | null> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })
    if (!response.ok) return null
    const list = await response.json() as unknown
    return Array.isArray(list) ? list as DesktopTarget[] : null
  } catch {
    return null
  }
}

async function findChatTarget(port: number): Promise<DesktopTarget | undefined> {
  const list = await listTargets(port)
  return list?.find(target => target.type === 'page' && isChatUrl(target.url) && target.webSocketDebuggerUrl !== undefined)
}

/**
 * The part of {@link DesktopPage} that task tidying uses.
 *
 * Declared separately so the tidy flow can be tested against a fake page: the
 * real one needs a live browser, but the script it evaluates can be inspected.
 */
export interface DesktopTidyPage {
  eval(expression: string, options?: { signal?: AbortSignal | undefined; timeout?: number | undefined }): Promise<any>
}

class DesktopPage {
  private nextId = 0
  private closed = false
  private readonly pending = new Map<number, {
    resolve: (value: Record<string, unknown>) => void
    reject: (error: Error) => void
    cleanup: () => void
  }>()

  private constructor(private readonly socket: SocketLike) {
    // Normal `close` is the usual way a user ends a session (they close the
    // window). Handling only `error` left a dead page cached: the next turn
    // reused it and waited for a command timeout instead of reconnecting.
    const failPending = (reason: string): void => {
      this.closed = true
      for (const entry of this.pending.values()) {
        entry.cleanup()
        entry.reject(new DesktopBridgeError(reason, 'desktop_unreachable'))
      }
      this.pending.clear()
    }
    socket.addEventListener('message', (raw: unknown) => {
      const data = (raw as { data?: unknown }).data
      if (typeof data !== 'string') return
      let message: { id?: number; result?: Record<string, unknown>; error?: { message?: string } }
      try { message = JSON.parse(data) as typeof message } catch { return }
      if (message.id === undefined) return
      const entry = this.pending.get(message.id)
      if (entry === undefined) return
      this.pending.delete(message.id)
      entry.cleanup()
      if (message.error !== undefined) entry.reject(new Error(message.error.message ?? 'CDP error'))
      else entry.resolve(message.result ?? {})
    })
    socket.addEventListener('error', () => failPending('豆包桌面客户端连接出错，已断开。'))
    socket.addEventListener('close', () => failPending('豆包桌面客户端连接已关闭。'))
  }

  static async connect(
    url: string,
    options: { signal?: AbortSignal | undefined; timeout?: number | undefined } = {},
  ): Promise<DesktopPage> {
    const socket = openSocket(url)
    if (socket === undefined) throw new DesktopBridgeError('当前 Node 没有 WebSocket，无法连接豆包桌面客户端。', 'desktop_unsupported')
    // A handshake that never opens or errors would hang forever, and the caller
    // waits for it INSIDE its own start deadline — so without this the 45 s
    // budget could not interrupt it and a cancelled chat kept the queue busy.
    const timeout = options.timeout ?? CALL_TIMEOUT_MS
    await new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const settle = (finish: () => void): void => {
        if (timer !== undefined) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        finish()
      }
      const onAbort = (): void => settle(() => reject(options.signal?.reason ?? abortError()))
      throwIfAborted(options.signal)
      socket.addEventListener('open', () => settle(resolve))
      socket.addEventListener('error', () => settle(() =>
        reject(new DesktopBridgeError('无法连接豆包桌面客户端调试端口。', 'desktop_unreachable'))))
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (timeout > 0) {
        timer = setTimeout(() => settle(() => reject(new DesktopBridgeError(
          `连接豆包桌面客户端超过 ${Math.round(timeout / 1000)} 秒未完成。`, 'desktop_timeout', 504,
        ))), timeout)
      }
    }).catch((error: unknown) => {
      // A half-open socket must not stay in the process: the next attempt needs
      // a fresh handshake against whatever page exists by then.
      try { socket.close() } catch { /* already gone */ }
      throw error
    })
    return new DesktopPage(socket)
  }

  get isClosed(): boolean { return this.closed }

  call(method: string, params: Record<string, unknown> = {}, options: { signal?: AbortSignal | undefined; timeout?: number | undefined } = {}): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new DesktopBridgeError('豆包桌面客户端连接已关闭。', 'desktop_unreachable'))
    throwIfAborted(options.signal)
    const id = ++this.nextId
    const timeout = options.timeout ?? CALL_TIMEOUT_MS
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const cleanup = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        this.pending.delete(id)
        cleanup()
        reject(options.signal?.reason ?? abortError())
      }
      this.pending.set(id, { resolve, reject, cleanup })
      if (timeout > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id)
          cleanup()
          reject(new DesktopBridgeError(`豆包桌面客户端 ${method} 超过 ${Math.round(timeout / 1000)} 秒未响应。`, 'desktop_timeout', 504))
        }, timeout)
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      try { this.socket.send(JSON.stringify({ id, method, params })) } catch (error) {
        this.pending.delete(id)
        cleanup()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async eval(expression: string, options: { signal?: AbortSignal | undefined; timeout?: number | undefined } = {}): Promise<any> {
    const result = await this.call('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    }, options)
    const details = result.exceptionDetails as { exception?: { description?: string }; text?: string } | undefined
    if (details !== undefined) {
      throw new DesktopBridgeError(`桌面页面脚本失败：${(details.exception?.description ?? details.text ?? 'exception').split('\n')[0]}`, 'desktop_ui')
    }
    return (result.result as { value?: unknown } | undefined)?.value
  }

  async key(key: string, options: { code?: string; keyCode?: number; text?: string } = {}): Promise<void> {
    const event = { key, code: options.code ?? key, windowsVirtualKeyCode: options.keyCode ?? 0, ...(options.text === undefined ? {} : { text: options.text }) }
    await this.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event })
    await this.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
  }

  close(): void {
    this.closed = true
    try { this.socket.close() } catch { /* already gone */ }
  }
}

let desktopPage: DesktopPage | undefined

/**
 * Drop the cached CDP connection.
 *
 * The client process keeps running; only our socket closes. CLI commands need
 * this before returning: an open WebSocket keeps Node's event loop alive, so
 * `doctor --desktop-login` / `--desktop-dom` / `--desktop-tidy` printed their
 * output and then hung forever instead of exiting.
 */
export function closeDesktopBridgePage(): void {
  desktopPage?.close()
  desktopPage = undefined
}

async function ensureDesktopPage(signal?: AbortSignal): Promise<DesktopPage> {
  if (desktopPage !== undefined && !desktopPage.isClosed) return desktopPage
  desktopPage = undefined
  const dataDir = desktopDataDir()
  const portFile = join(dataDir, 'port')
  try {
    const saved = Number(readFileSync(portFile, 'utf8').trim())
    if (Number.isInteger(saved) && saved > 0 && saved < 65536) {
      const existing = await findChatTarget(saved)
      if (existing?.webSocketDebuggerUrl !== undefined) {
        desktopPage = await DesktopPage.connect(existing.webSocketDebuggerUrl, { signal, timeout: START_TIMEOUT_MS })
        return desktopPage
      }
    }
  } catch { /* no saved page */ }

  const binary = desktopBridgeAppPath()
  if (binary === undefined) {
    throw new DesktopBridgeError(
      '未找到豆包工作 / 豆包桌面客户端。请安装客户端，或设置 DSH_DOUBAO_DESKTOP_APP 指向可执行文件；也可以在需要时切回直连（--relay off）。',
      'desktop_app_missing',
    )
  }
  mkdirSync(join(dataDir, 'profile'), { recursive: true })
  const port = await freePort()
  let command = binary
  let args = [`--remote-debugging-port=${port}`, `--user-data-dir=${join(dataDir, 'profile')}`]
  if (process.platform === 'darwin') {
    const marker = binary.indexOf('.app/')
    if (marker >= 0) {
      command = '/usr/bin/open'
      args = ['-n', '-a', binary.slice(0, marker + 4), '--args', ...args]
    }
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false })
    child.once('error', () => { /* surfaced by the target timeout below */ })
    child.unref()
  } catch (error) {
    throw new DesktopBridgeError(`启动豆包桌面客户端失败：${(error as Error).message}`, 'desktop_launch')
  }
  writeJsonAtomic(portFile, Number(port))
  const deadline = Date.now() + START_TIMEOUT_MS
  while (Date.now() < deadline) {
    throwIfAborted(signal)
    const target = await findChatTarget(port)
    if (target?.webSocketDebuggerUrl !== undefined) {
      desktopPage = await DesktopPage.connect(target.webSocketDebuggerUrl, {
        signal,
        timeout: Math.max(1_000, deadline - Date.now()),
      })
      return desktopPage
    }
    await sleep(400, signal)
  }
  throw new DesktopBridgeError('豆包桌面客户端调试端口未就绪。请确认客户端已启动并打开对话页；Windows 可用任务管理器关闭旧的独立窗口后重试。', 'desktop_start_timeout', 504)
}

/** Open the dedicated signed-in desktop window (used by the CLI). */
export async function openDesktopWindow(signal?: AbortSignal): Promise<{ url: string; signedIn: boolean; name: string; appPath: string }> {
  const page = await ensureDesktopPage(signal)
  const state = await page.eval(STATE, { signal })
  // This window is where a human signs in, so make sure it is visible even if
  // an earlier bridge call had minimized it.
  await restoreDesktopWindow()
  return {
    url: String(state?.url ?? ''),
    signedIn: state?.signedIn === true,
    name: String(state?.name ?? ''),
    appPath: desktopBridgeAppPath() ?? '',
  }
}

/** CDP port the bridge wrote for its dedicated client, if it has one. */
function desktopDebugPort(): number | undefined {
  try {
    const port = Number(readFileSync(join(desktopDataDir(), 'port'), 'utf8').trim())
    return Number.isInteger(port) && port > 0 && port < 65_536 ? port : undefined
  } catch {
    return undefined
  }
}

/**
 * Minimize / restore the dedicated client window.
 *
 * The bridge runs the client in the background for the user; a full window
 * popping up on every message is noise. Once a turn is admitted (and the
 * account is signed in) the window is minimized. Sign-in is the exception:
 * `openDesktopWindow` (--desktop-login) and the signed-out path in `askDesktop`
 * restore it instead, so the login surface stays visible.
 *
 * CDP's Browser.getWindowForTarget answers "Browser window not found" on this
 * Electron client, so on Windows the window is minimized through Win32
 * ShowWindow. The process is selected by the bridge's own
 * `--remote-debugging-port=<port>` (read from our port file): unique to the
 * dedicated bridge instance, so the user's own 豆包 window is never touched.
 * Elsewhere this is a best-effort no-op.
 */
async function controlDesktopWindow(action: 'minimize' | 'restore'): Promise<boolean> {
  if (process.platform !== 'win32') return false
  const port = desktopDebugPort()
  if (port === undefined) return false
  // Encoded as UTF-16LE (PowerShell -EncodedCommand) so no quoting can break
  // the embedded C# or the port.
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class DshDoubaoWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
}
"@
$hit = $false
$procs = Get-CimInstance Win32_Process -Filter "Name='Doubao.exe' OR Name='DoubaoWork.exe'"
foreach ($p in $procs) {
  if (-not $p.CommandLine) { continue }
  if (-not $p.CommandLine.Contains('--remote-debugging-port=${String(port)}')) { continue }
  if ($p.CommandLine.Contains('--type=')) { continue }
  $proc = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
  if (-not $proc -or $proc.MainWindowHandle -eq 0) { continue }
  $ptr = [IntPtr]$proc.MainWindowHandle
  if ('${action}' -eq 'minimize') {
    if (-not [DshDoubaoWindow]::IsIconic($ptr)) { [DshDoubaoWindow]::ShowWindow($ptr, 6) | Out-Null }
    if ([DshDoubaoWindow]::IsIconic($ptr)) { $hit = $true }
  } else {
    [DshDoubaoWindow]::ShowWindow($ptr, 9) | Out-Null
    $hit = $true
  }
}
if ($hit) { [Console]::Out.WriteLine('ok') } else { [Console]::Out.WriteLine('miss') }
`
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return await new Promise<boolean>((resolve) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
        { windowsHide: true, timeout: 15_000 },
        (error, stdout) => { resolve(error === null && String(stdout).includes('ok')) },
      )
    } catch {
      resolve(false)
    }
  })
}

/** Put the dedicated client window out of the way for a chat turn. */
export async function minimizeDesktopWindow(): Promise<boolean> {
  return await controlDesktopWindow('minimize')
}

/** Bring the window back when the client needs the user to sign in. */
export async function restoreDesktopWindow(): Promise<boolean> {
  return await controlDesktopWindow('restore')
}

/**
 * Print what the task list ACTUALLY looks like, without changing anything.
 *
 * Task tidying (`TIDY`) depends on selectors that could only be guessed from
 * other parts of this file. Guessing wrong is safe — the script skips what it
 * cannot recognise — but it is also invisible, so the feature would look broken
 * with no explanation. This command replaces the guess with the real structure:
 * it reports the rows the sidebar offers and the menu items their "more" button
 * opens.
 *
 * Read-only by contract: it opens the menu, reads it, and closes it again. It
 * never clicks an item and never deletes anything.
 */
export async function describeDesktopTaskList(signal?: AbortSignal): Promise<string> {
  const page = await ensureDesktopPage(signal)
  const probe = `(() => {
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const active = /\\/chat\\/([0-9A-Za-z_-]+)/.exec(location.href);
    const recent = Array.from(document.querySelectorAll('[data-testid=conversation-section] [data-testid=conversation-list-v2-item]'))
      .map((e) => ({ id: e.getAttribute('data-conversation-id') || '', text: norm(e.innerText).slice(0, 60) }));
    const projectSection = document.querySelector('[data-testid=project-grouped-section]');
    return {
      url: location.href,
      activeId: active ? active[1] : '',
      recent,
      projectsText: projectSection ? norm(projectSection.innerText).slice(0, 200) : '',
    };
  })()`
  const result = await page.eval(probe, { signal, timeout: 4_000 }) as {
    url?: string
    activeId?: string
    recent?: Array<{ id: string; text: string }>
    projectsText?: string
  } | undefined
  const recent = result?.recent ?? []
  // Also read the first row's menu: opened with a synthetic mouse PointerEvent
  // (the same way tidying opens it), labels read, then Escape closes it. No
  // menu item is activated.
  let menu: string[] = []
  const firstId = recent[0]?.id
  if (firstId) {
    try {
      const labels = await page.eval(`(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const row = Array.from(document.querySelectorAll('[data-testid=conversation-section] [data-testid=conversation-list-v2-item]')).find((e) => e.getAttribute('data-conversation-id') === ${JSON.stringify(firstId)});
        if (!row) return [];
        const more = row.querySelector('[data-testid=chat_list_item_more_button]');
        if (!more) return [];
        more.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, view: window, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }));
        await wait(400);
        const items = Array.from(document.querySelectorAll('[role=menuitem]')).map((e) => String(e.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean);
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
        await wait(200);
        return items;
      })()`, { signal, timeout: 8_000 }) as unknown
      if (Array.isArray(labels)) menu = labels.filter((v): v is string => typeof v === 'string')
    } catch { /* diagnostics are best effort */ }
  }
  return [
    `窗口：${String(result?.url ?? '')}`,
    `当前对话：${String(result?.activeId ?? '')}`,
    `「最近」中的对话：${recent.length} 个`,
    ...recent.slice(0, 20).map(row => `  - ${row.id}  ${row.text}`),
    `侧栏项目区：${String(result?.projectsText ?? '')}`,
    menu.length === 0
      ? '未读到「更多」菜单（该行可能没有菜单按钮，或菜单结构需要调整）'
      : `「更多」菜单项：${menu.join(' / ')}`,
    '',
    '以上仅为读取结果，未点击任何菜单项，也未删除或移动任何对话。',
  ].join('\n')
}

/** Close only this process's CDP socket; never kills the app. */
export function closeDesktopBridgeForTests(): void {
  desktopPage?.close()
  desktopPage = undefined
}

// ---- page-side scripts ----------------------------------------------------

const LIB = String.raw`
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const press = (el) => { for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); };
const dismiss = async () => {
  if (!$$("[role=menu]").some((m) => $$("[role=menuitem]", m).length)) return;
  const at = $(".ProseMirror") || document.body;
  for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup"]) at.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, view: window, pointerType: "mouse" }));
  await wait(200);
};
const message = (el) => {
  if (!el) return null;
  const k = Object.keys(el).find((k) => k.startsWith("__reactFiber"));
  let f = k && el[k];
  for (let d = 0; f && d < 40; d++, f = f.return) { const m = f.memoizedProps && f.memoizedProps.message; if (m && m.message_id !== undefined && m.content_blocks_v2) return m; }
  return null;
};
`

const js = (body: string): string => `(async () => { ${LIB}\n${body} })()`

const STATE = js(`
  const sb = $("[data-testid=sidebar_bottom]");
  const login = sb ? $$("button, [role=button]", sb).some((b) => b.innerText.trim() === "登录") : false;
  const out = location.href.includes("from_logout");
  return { url: location.href, signedIn: !!sb && !login && !out, name: sb ? sb.innerText.split("\\n")[0].trim() : "", input: !!($(".ProseMirror") && $(".ProseMirror").editor) };
`)

const NEW_TASK = js(`
  const b = $("[data-testid=create_office_task_button] [role=button]") || $("[data-testid=create_office_task_button]");
  if (!b) return "no new-task button";
  b.click();
  for (let i = 0; i < 50; i++) {
    await wait(100);
    if (!$$("[data-testid=send_message]").length && $(".ProseMirror") && $(".ProseMirror").editor) return "";
  }
  return "the new task did not open";
`)

const CLOUD = js(`
  const label = () => { const b = $("[data-testid=chat_input_action_mode]"); return b && b.isConnected !== false ? b.innerText.trim() : null; };
  const settled = async (want) => {
    let last, same = 0;
    for (let i = 0; i < 30; i++) {
      const now = label();
      same = now === last ? same + 1 : 0;
      last = now;
      if (same >= 2 && now !== null && (!want || now === want)) return now;
      await wait(100);
    }
    return last;
  };
  const now = await settled();
  if (now === null) return "no mode button";
  if (now === "云电脑") return "";
  const find = () => $$("[role=menuitem]").find((e) => e.innerText.includes("云电脑"));
  let it;
  for (let i = 0; i < 50 && !it; i++) {
    const b = $("[data-testid=chat_input_action_mode]");
    if (i % 10 === 0 && b && !$$("[role=menuitem]").length) press(b);
    await wait(100);
    it = find();
  }
  if (!it) return "no 云电脑 in the mode menu";
  press(it);
  const after = await settled("云电脑");
  return after === "云电脑" ? "" : "the mode stayed " + (after ?? "");
`)

const pickModel = (label: string): string => js(`
  const label = ${JSON.stringify(label)};
  const b = $("[data-testid=chat_input_action_model]");
  if (!b) return "no model button";
  if (b.innerText.split("\\n")[0].trim() === label) return "";
  const esc = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  press(b);
  let it;
  for (let i = 0; i < 20 && !it; i++) {
    await wait(100);
    const rows = $$("[role=menu] [role=menuitem]").filter((e) => e.getAttribute("aria-haspopup") !== "menu");
    it = rows.find((e) => e.innerText.split("\\n")[0].trim() === label);
  }
  if (!it) { esc(); return "no " + label + " in the model menu"; }
  if (it.innerText.includes("升级")) { esc(); return "upgrade"; }
  press(it);
  await wait(200);
  return "";
`)

const EFFORT = (name: string): string => js(`
  const name = ${JSON.stringify(name)};
  const b = $("[data-testid=chat_input_action_model]");
  if (!b) return "no model button";
  const LEVELS = ["低", "中", "高", "极高", "最高"];
  const now = () => b.innerText.split("\\n").map((x) => x.trim()).filter(Boolean).find((x) => LEVELS.includes(x)) || "";
  if (now() === name) return "";
  const esc = () => { for (let i = 0; i < 2; i++) document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); };
  press(b);
  let row;
  for (let i = 0; i < 20 && !row; i++) { await wait(100); row = $$("[role=menu] [role=menuitem]").find((e) => e.getAttribute("aria-haspopup") === "menu" && e.innerText.includes("推理强度")); }
  if (!row) { esc(); return "no 推理强度 in the model menu"; }
  for (const t of ["pointerenter", "pointermove", "pointerover"]) row.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerType: "mouse" }));
  row.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  let it;
  for (let i = 0; i < 20 && !it; i++) { await wait(100); it = $$("[role=menu]").filter((m) => !m.contains(row)).flatMap((m) => $$("[role=menuitem]", m)).find((e) => e.innerText.split("\\n")[0].trim() === name); }
  if (!it) { esc(); return "no " + name + " under 推理强度"; }
  press(it);
  for (let i = 0; i < 10 && now() !== name; i++) await wait(100);
  await dismiss();
  return now() === name ? "" : "推理强度 stayed " + now();
`)

const fillComposer = (text: string): string => js(`
  await dismiss();
  const ed = $(".ProseMirror") && $(".ProseMirror").editor;
  if (!ed) return -1;
  const lines = ${JSON.stringify(text.split('\n'))};
  ed.chain().clearContent(true).insertContent(lines.map((l) => ({ type: "paragraph", content: l ? [{ type: "text", text: l }] : [] }))).focus("end").run();
  return ed.getText({ blockSeparator: "\\n" }).length;
`)

const SEND = js(`
  await dismiss();
  const b = $("[data-testid=chat_input_send_button]");
  if (!b || b.disabled || b.getAttribute("aria-disabled") === "true") return false;
  b.click();
  return true;
`)

const STOP = js(`
  const shown = (e) => !String(e.getAttribute("class") || "").split(/\\s+/).includes("!hidden");
  const b = $$("[data-testid=chat_input_local_break_button]").find(shown) || $("[data-testid=stop_generate]");
  if (!b) return "no stop button";
  press(b);
  for (let i = 0; i < 5; i++) {
    await wait(100);
    const ok = $$("[role=dialog] button, [role=alertdialog] button").find((e) => { const t = e.innerText.trim(); return t === "停止" || t === "确定" || t === "确认"; });
    if (ok) { press(ok); break; }
  }
  return "";
`)

const ACTS: Record<number, string> = {
  10008: '运行代码', 10016: '调用工具', 10019: '操作文件', 10020: '生成文件',
  10021: '写代码文件', 10022: '编程', 10024: '调用工具', 10028: '打开本地文件夹',
  10030: '生成产物', 10041: '请求确认操作', 10047: '操作电脑', 10058: '修改产物',
  10063: '读写本地文件', 10066: '申请权限', 10068: '操作电脑', 10069: '操作浏览器',
  10071: '调用工具', 10083: '运行代码', 10086: '调用 MCP', 10087: '改代码', 10100: '操作电脑',
}

/**
 * Project that bridge-created conversations are filed into.
 *
 * The desktop client's sidebar keeps a 项目 (project) section above 最近
 * (recent). Moving a conversation into a project takes it OUT of 最近, which is
 * what keeps that list readable after a day of bridge turns. The project is
 * chosen by name because its id is per-account state, not something this plugin
 * can know in advance.
 */
export const DESKTOP_TIDY_PROJECT = 'dsh-connect-doubao-plus'

/**
 * Task tidying: file a conversation into {@link DESKTOP_TIDY_PROJECT}.
 *
 * Selectors below are the client's REAL sidebar DOM (measured against a live
 * signed-in Doubao Work window, 2026-12-18). An earlier version guessed
 * `office_task_item` / `task_item` and never matched anything.
 *
 * The sidebar is built from Radix dropdown menus. Driving them with real CDP
 * mouse moves works, but costs ~20 s per conversation on this client: each
 * `mouseMoved` waits ~5 s for a frame in the background bridge window.
 * Synthetic DOM PointerEvents carrying the full mouse fields (pointerId,
 * isPrimary, pointerType, button=-1 for hover) open the same menus in
 * milliseconds and still go through React's handlers — verified end-to-end
 * against the live window (one move took ~2 s, almost all of it fixed waits).
 *
 * Path: row's 更多 button → 更多 → 移动到项目 → the menu item whose label is
 * exactly `dsh-connect-doubao-plus`.
 *
 * Deliberately conservative:
 *   * only the row's own 更多 button and the named project entry are clicked;
 *     归档 / 删除 are never pressed;
 *   * only rows inside [data-testid=conversation-section] (最近) are looked at,
 *     so a conversation already under a project is left alone;
 *   * if the project or any menu is missing, Escape closes the menu and the
 *     answer is "not moved" — never an error in the user's turn.
 */
function tidyConversationScript(conversationId: string): string {
  return `(async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const norm = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
    const id = ${JSON.stringify(conversationId)};
    const item = () => Array.from(document.querySelectorAll('[data-testid=conversation-section] [data-testid=conversation-list-v2-item]')).find((e) => e.getAttribute('data-conversation-id') === id);
    const escape = async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
      await wait(200);
    };
    if (document.querySelectorAll('[role=menuitem]').length > 0) await escape();
    const row = item();
    if (!row) return 'absent';
    row.scrollIntoView({ block: 'nearest' });
    await wait(120);
    const more = row.querySelector('[data-testid=chat_list_item_more_button]');
    if (!more) return 'no-more-button';
    const down = (el) => el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, view: window, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }));
    const hover = (el) => {
      const r = el.getBoundingClientRect();
      const init = { bubbles: true, cancelable: true, view: window, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: -1, buttons: 0, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false };
      el.dispatchEvent(new PointerEvent('pointermove', init));
      el.dispatchEvent(new PointerEvent('pointerover', init));
      el.dispatchEvent(new PointerEvent('pointerenter', init));
    };
    const until = async (fn, ms = 1500) => {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (fn()) return true; await wait(50); }
      return fn();
    };
    down(more);
    let submenu = null;
    if (!await until(() => (submenu = document.querySelector('[data-testid=conversation-more-submenu-trigger]')))) { await escape(); return 'no-submenu'; }
    await wait(80);
    hover(submenu);
    let move = null;
    if (!await until(() => (move = document.querySelector('[data-testid=conversation-list-v2-move-to-project-trigger]')))) { await escape(); return 'no-move-to-project'; }
    await wait(80);
    hover(move);
    let project = null;
    if (!await until(() => (project = Array.from(document.querySelectorAll('[role=menuitem]')).find((e) => norm(e.innerText) === ${JSON.stringify(DESKTOP_TIDY_PROJECT)})))) { await escape(); return 'no-project'; }
    await wait(180);
    project = Array.from(document.querySelectorAll('[role=menuitem]')).find((e) => norm(e.innerText) === ${JSON.stringify(DESKTOP_TIDY_PROJECT)}) || project;
    down(project);
    project.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, view: window, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 0 }));
    project.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, view: window }));
    project.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    if (!await until(() => !item(), 1500)) { await escape(); return 'still-listed'; }
    return 'moved';
  })()`
}

/**
 * Run the tidy script against a page-like object (real DesktopPage or a test
 * double). Returns true only when the row is confirmed gone from 最近.
 */
export async function moveConversationToProject(
  page: DesktopTidyPage,
  conversationId: string,
  options: { attempts?: number; intervalMs?: number } = {},
): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]+$/.test(conversationId)) return false
  // The sidebar occasionally drops the first selection when it is mid-render
  // (observed live: menu closed, row still under 最近). A second attempt after
  // a short pause lands it; 'absent' means the row is already gone, so stop.
  const attempts = options.attempts ?? 3
  const intervalMs = options.intervalMs ?? 400
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const outcome = await page.eval(tidyConversationScript(conversationId), { timeout: 20_000 })
      if (process.env.DSH_DOUBAO_DEBUG_TIDY === '1') {
        process.stderr.write(`[tidy] ${conversationId} => ${String(outcome)} (attempt ${String(attempt + 1)})\n`)
      }
      if (outcome === 'moved') return true
      if (outcome === 'absent') return false
    } catch {
      /* evaluation can fail while the list re-renders; retry */
    }
    await sleep(intervalMs)
  }
  return false
}

/** File the conversation currently shown by the bridge window into the project. */
export async function tidyDesktopConversation(): Promise<boolean> {
  const page = await ensureDesktopPage()
  const active = await page.eval(`(() => {
    const m = /\\/chat\\/([0-9A-Za-z_-]+)/.exec(location.href);
    return m ? m[1] : '';
  })()`, { timeout: 4_000 }) as unknown
  if (typeof active !== 'string' || active === '') return false
  return await moveConversationToProject(page, active)
}

/** File every conversation still listed under 最近 into the project. */
export async function tidyDesktopConversations(): Promise<{ moved: number; failed: string[] }> {
  const page = await ensureDesktopPage()
  const ids = await page.eval(`(() => Array.from(document.querySelectorAll('[data-testid=conversation-section] [data-testid=conversation-list-v2-item]'))
    .map((e) => e.getAttribute('data-conversation-id'))
    .filter((v) => typeof v === 'string' && v !== ''))()`, { timeout: 4_000 }) as unknown
  const list = Array.isArray(ids) ? ids.filter((v): v is string => typeof v === 'string') : []
  let moved = 0
  const failed: string[] = []
  for (const id of list) {
    if (await moveConversationToProject(page, id)) moved += 1
    else failed.push(id)
  }
  return { moved, failed }
}

const FULL_SIZE = [['image_ori', 'url'], ['image_preview', 'url'], ['image_preview_resize', 'url'], ['imageOri', 'url'], ['imagePreview', 'url'], ['imagePreviewResize', 'url']]

const READ = js(`
  const ACTS = ${JSON.stringify(ACTS)};
  const FULL = ${JSON.stringify(FULL_SIZE)};
  const at = (o, keys) => { for (const k of keys) { let v = o; for (const p of k) v = v && typeof v === "object" ? v[p] : undefined; if (typeof v === "string" && v.trim()) return v.trim(); } return ""; };
  const sends = $$("[data-testid=send_message]");
  const replies = $$("[data-testid=receive_message]");
  const acts = [];
  const images = [];
  let refused = 0;
  const add = (u) => { if (u && (u.startsWith("https://") || u.startsWith("http://")) && !images.includes(u)) images.push(u); };
  const creation = (im) => { if (!im || typeof im !== "object") return; if (im.status === 3 || im.status === 4) { refused++; return; } add(at(im, FULL)); };
  for (const el of replies) {
    const m = message(el);
    for (const b of (m && m.content_blocks_v2) || []) {
      const a = ACTS[b && b.block_type];
      if (a && !acts.includes(a)) acts.push(a);
      const c = (b && b.content) || {};
      if (b && b.block_type === 10010) for (const im of (c.gen_image_block && c.gen_image_block.images) || []) add(im && ((im.full_size_url && im.full_size_url[0]) || im.main_site_url || im.thumb_url));
      else if (b && b.block_type === 2074) for (const cr of (c.creation_block && c.creation_block.creations) || []) { if (cr && Number(cr.type) === 1) creation(cr.image); }
      else if (b && b.block_type === 10084) for (const md of (c.rich_media_layout_block && c.rich_media_layout_block.media) || []) { const cr = md && Number(md.type) === 6 && (md.creation || md.creationItem); if (cr) creation(cr.image); }
    }
  }
  const modeEl = $("[data-testid=chat_input_action_mode]");
  const mode = modeEl ? modeEl.innerText.trim() : "";
  const places = [];
  for (const el of [...sends, ...replies]) {
    const m = message(el);
    let p = m && m.ext && m.ext.general_task_param;
    if (typeof p === "string") { try { p = JSON.parse(p); } catch { p = null; } }
    if (p && typeof p === "object") { const rt = Number(p.runtime_type); if (rt === 2) places.push("local"); else if (rt === 1 || rt === 3) places.push("cloud"); }
  }
  const runtime = places.includes("local") ? "local" : places.length ? "cloud" : "";
  const r = replies.length ? message(replies[replies.length - 1]) : null;
  if (!r) return { sends: sends.length, reply: false, acts, mode, runtime, images, refused, text: "", reasoning: "", id: "", finished: false, error: "" };
  const blocks = r.content_blocks_v2 || [];
  const thinking = new Set(blocks.filter((b) => b.block_type === 10040).map((b) => b.block_id));
  let text = "", reasoning = "";
  for (const b of blocks) {
    const t = b.content && b.content.text_block;
    if (b.block_type !== 10000 || !t || typeof t.text !== "string") continue;
    if (b.parent_id && thinking.has(b.parent_id)) reasoning += t.text;
    else text += t.text;
  }
  const ext = r.ext || {};
  return { sends: sends.length, reply: true, acts, mode, runtime, images, refused, id: String(r.message_id || r.unique_id || ""), text, reasoning,
    finished: ext.is_finish === "1" || !!(r.final_status && r.final_status.session),
    status: (r.final_status && r.final_status.session) || "", reason: ext.finish_reason_chat || "", error: r.error_details ? JSON.stringify(r.error_details) : "" };
`)

// ---- turns ----------------------------------------------------------------

export interface DesktopRead {
  text: string
  reasoning: string
  id: string
  images: string[]
  sends: number
  acts: string[]
  mode: string
  runtime: string
  reply: boolean
  finished: boolean
  error: string
}

/**
 * What one poll snapshot means for a turn that is still running.
 *
 * `'continue'` is the answer for EVERY non-image snapshot, including one where
 * Doubao has started using tools ("操作文件", "运行代码", …). That was once an
 * abort ("豆包的智能体没有只回复文字，而是开始在云电脑上自己动手"), which killed
 * the very turns that legitimately needed to work before answering. The work is
 * the request; the poll loop simply waits until `finished` and the stall/total
 * timers in `askDesktop` remain the only bound.
 *
 * The one early exit is an image turn that has already produced pictures: the
 * image tool itself shows up as an act, so waiting for `finished` there would
 * add nothing and could time out on a trailing "act" notification.
 */
export function desktopPollAction(
  read: Pick<DesktopRead, 'acts' | 'images'>,
  options: { images?: boolean } = {},
): 'continue' | 'image-done' {
  if (options.images === true && read.acts.length > 0 && read.images.length > 0) return 'image-done'
  return 'continue'
}

export interface DesktopChatOptions {
  /** Doubao work-task model label; unknown labels fall back to 自动. */
  model?: string
  /** low / mid / high / xhigh / max, or a raw Doubao effort name. */
  effort?: string
  signal?: AbortSignal
  onUpdate?: (read: DesktopRead) => void
  images?: boolean
}

const effortName = (value: string | undefined): string | undefined => {
  if (value === undefined || value.trim() === '') return undefined
  const key = value.trim().toLowerCase()
  const names: Record<string, string> = { low: '低', mid: 'medium', medium: '中', high: '高', xhigh: '极高', max: '最高' }
  if (key === 'mid') return '中'
  return names[key] ?? value.trim()
}

function pausePath(): string { return join(desktopDataDir(), 'pause.json') }

/**
 * In-process copy of the persisted pause.
 *
 * The file is the cross-process record, but it is also the one thing that must
 * not decide a turn's outcome: a full or read-only disk would otherwise replace
 * a finished reply (or a 429 with its wait) with an unrelated EACCES. Keeping
 * the deadline in memory means a failed write only loses the cross-restart
 * persistence, not the turn.
 */
let desktopPauseUntil = 0

function pausedUntil(): number {
  const memory = desktopPauseUntil > Date.now() ? desktopPauseUntil : 0
  try {
    const value = JSON.parse(readFileSync(pausePath(), 'utf8')) as { until?: unknown }
    const persisted = typeof value.until === 'number' && value.until > Date.now() ? value.until : 0
    return Math.max(memory, persisted)
  } catch { return memory }
}

/** Record a pause. A failed write is reported, never thrown into the turn. */
function setDesktopPause(until: number): void {
  desktopPauseUntil = until > Date.now() ? until : 0
  try {
    writeJsonAtomic(pausePath(), { until })
  } catch (error) {
    process.stderr.write(`[desktop] 暂停记录未能写盘，仅在本进程生效：${(error as Error).message}\n`)
  }
}

let desktopQueue: Promise<unknown> = Promise.resolve()

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const run = desktopQueue.then(operation, operation)
  desktopQueue = run.then(() => undefined, () => undefined)
  return run
}

async function step(page: DesktopPage, expression: string, what: string, signal?: AbortSignal): Promise<void> {
  const why = await page.eval(expression, { signal })
  if (typeof why === 'string' && why !== '') {
    throw new DesktopBridgeError(`豆包桌面客户端${what}失败：${why}`, 'desktop_ui')
  }
}

async function pickModelWithFallback(page: DesktopPage, label: string, signal?: AbortSignal): Promise<string> {
  if (label === '' || label === '自动') {
    const picked = await page.eval(pickModel('自动'), { signal })
    if (typeof picked === 'string' && picked !== '') throw new DesktopBridgeError(`选择模型失败：${picked}`, 'desktop_ui')
    return '自动'
  }
  const picked = await page.eval(pickModel(label), { signal })
  if (typeof picked === 'string' && picked.startsWith('no ')) {
    const fallback = await page.eval(pickModel('自动'), { signal })
    if (typeof fallback === 'string' && fallback !== '') throw new DesktopBridgeError(`选择模型失败：${fallback}`, 'desktop_ui')
    return '自动'
  }
  if (typeof picked === 'string' && picked !== '') throw new DesktopBridgeError(`选择模型失败：${picked}`, 'desktop_ui')
  return label
}

async function askDesktop(prompt: string, options: DesktopChatOptions = {}): Promise<DesktopRead> {
  const text = String(prompt ?? '')
  if (text.length > MAX_PROMPT_CHARS) throw new DesktopBridgeError('桌面桥接的提示词过长，请压缩上下文后重试。', 'desktop_prompt_too_long', 400)
  return enqueue(async () => {
    const signal = options.signal
    throwIfAborted(signal)
    const pause = pausedUntil()
    if (pause > Date.now()) {
      const wait = pause - Date.now()
      throw new DesktopBridgeError(
        `桌面客户端账号额度暂时用尽，已暂停 ${Math.ceil(wait / 1000)} 秒，避免继续发起任务。`,
        'desktop_paused', 429, wait,
      )
    }
    const page = await ensureDesktopPage(signal)
    try {
      const state = await page.eval(STATE, { signal })
      if (state?.signedIn !== true) {
        // Signing in needs a visible window: undo a minimize from an earlier call.
        await restoreDesktopWindow()
        throw new DesktopBridgeError(
          '豆包桌面客户端尚未登录。请运行 dsh-connect-doubao-plus-doctor --desktop-login 打开专属窗口完成一次登录。',
          'desktop_signed_out', 401,
        )
      }
      // Signed in, so the bridge can work in the background: get the dedicated
      // window out of the user's way for this call (best effort; never fails a turn).
      await minimizeDesktopWindow()
      await step(page, NEW_TASK, '新建任务', signal)
      await step(page, CLOUD, '切换到云电脑', signal)
      const selectedModel = await pickModelWithFallback(page, options.model ?? '自动', signal)
      const effort = effortName(options.effort)
      if (effort !== undefined) {
        const set = await page.eval(EFFORT(effort), { signal })
        if (typeof set === 'string' && set !== '' && !set.startsWith('no ')) {
          throw new DesktopBridgeError(`设置推理强度失败：${set}`, 'desktop_ui')
        }
      }
      const filled = await page.eval(fillComposer(text), { signal })
      if (typeof filled !== 'number' || filled < 0) throw new DesktopBridgeError('没有找到豆包桌面客户端的输入框。', 'desktop_ui')
      if (filled === 0) throw new DesktopBridgeError('输入框为空，无法发送请求。', 'desktop_ui')
      /**
       * Everything from the FIRST submit attempt is inside the stop scope.
       *
       * The click can land and the CDP reply can then be lost to a cancellation,
       * which used to leave the try block before it started — so a task Doubao
       * had already accepted kept running with nobody reading it. `mayHaveSent`
       * marks the point after which a bounded STOP is attempted on every exit.
       */
      let mayHaveSent = false
      let done = false
      try {
        mayHaveSent = true
        const sentClick = await page.eval(SEND, { signal })
        if (sentClick !== true) await page.key('Enter', { keyCode: 13, text: '\r' })
        const start = Date.now()
        let changed = start
        let sent = false
        let wait = 150
        let last: DesktopRead | undefined
        for (;;) {
          await sleep(wait, signal)
          let read: DesktopRead | undefined
          try {
            read = await page.eval(READ, { signal, timeout: QUERY_TIMEOUT_MS }) as DesktopRead | undefined
          } catch (error) {
            throwIfAborted(signal)
            if (Date.now() - changed > REPLY_TIMEOUT_MS) throw new DesktopBridgeError('豆包的回复停了三分钟。', 'desktop_timeout', 504)
            if (Date.now() - start > TOTAL_TIMEOUT_MS) throw new DesktopBridgeError('豆包的回复超过了 15 分钟。', 'desktop_timeout', 504)
            wait = Math.min(900, wait * 2)
            continue
          }
          if (read === undefined || read === null || typeof read !== 'object') {
            wait = Math.min(900, wait * 2)
            continue
          }
          const now = Date.now()
          /**
           * An agent that starts working is NOT misbehaviour any more.
           *
           * The user asked for the work, and a task turn legitimately runs code,
           * reads files or operates the cloud computer before answering. An
           * earlier version aborted the turn the moment `acts` became non-empty
           * ("豆包的智能体没有只回复文字，而是开始在云电脑上自己动手（操作文件）"),
           * which killed exactly the turn it was meant to serve. Keep polling
           * until the reply is finished; the stall timer (3 min) and total timer
           * (15 min) below remain the only bounds.
           */
          if (desktopPollAction(read, options) === 'image-done') {
            done = true
            return finalizeDesktopRead(read)
          }
          if (!sent) {
            if (read.sends > 0) sent = true
            else if (now - start > 15_000) throw new DesktopBridgeError('豆包没有发出这条消息。', 'desktop_ui')
            else continue
          }
          if (read.reply !== true) {
            if (now - start > 120_000) throw new DesktopBridgeError('豆包两分钟没有回复。', 'desktop_timeout', 504)
            continue
          }
          if (last === undefined || read.text !== last.text || read.reasoning !== last.reasoning || read.images.length !== last.images.length) {
            changed = now
            last = read
            options.onUpdate?.(read)
            wait = 150
          } else {
            wait = Math.min(900, Math.max(150, Math.round(wait * 1.5)))
          }
          if (read.finished) {
            // Quota first: a spent-allowance notice is a complete reply with no
            // pictures. Checking "no image" before it reported a plain 502 and
            // skipped the pause, so the next turn hit the same wall immediately.
            const notice = spentNotice(read.text)
            if (notice !== undefined) {
              const wait = quotaNoticeBackoffMs(notice)
              setDesktopPause(Date.now() + wait)
              throw new DesktopBridgeError(`豆包：${notice.words}`, 'desktop_quota', 429, wait)
            }
            if (options.images === true && read.images.length === 0) {
              throw new DesktopBridgeError(read.text.trim() !== '' ? `豆包这次没有生成图片：${read.text.trim().slice(0, 300)}` : '豆包这次没有生成图片。', 'desktop_no_image', 502)
            }
            if (read.text === '' && read.reasoning === '' && read.error !== '') {
              throw new DesktopBridgeError(`豆包没有回复（${read.error}）`, 'desktop_failed', 502)
            }
            done = true
            return finalizeDesktopRead(read)
          }
          if (now - changed > REPLY_TIMEOUT_MS) throw new DesktopBridgeError('豆包的回复停了三分钟。', 'desktop_timeout', 504)
          if (now - start > TOTAL_TIMEOUT_MS) throw new DesktopBridgeError('豆包的回复超过了 15 分钟。', 'desktop_timeout', 504)
        }
      } finally {
        if (!done && mayHaveSent) {
          try { await page.eval(STOP, { timeout: 5_000 }) } catch { /* the task may already be done */ }
        }
        /**
         * File the conversation into the project AFTER the turn, never before
         * the reply is read.
         *
         * Best effort on purpose: a layout change that hides the menu must not
         * turn a successful answer into a failure. An aborted turn is not
         * tidied — the client may be mid-render — but the next turn's sweep (or
         * `--desktop-tidy`) catches up.
         */
        if (signal?.aborted !== true) {
          try { await tidyDesktopConversation() } catch { /* tidying is cosmetic */ }
        }
      }
    } catch (error) {
      if (error instanceof DesktopBridgeError && (error.code === 'desktop_unreachable' || error.code === 'desktop_timeout')) {
        desktopPage?.close()
        desktopPage = undefined
      }
      throw error
    }
  })
}

/** A turn that ended as real output proves the allowance is back. */
function finalizeDesktopRead(read: DesktopRead): DesktopRead {
  setDesktopPause(0)
  return read
}

function ratioOf(size: string): string {
  const s = size.trim()
  const colon = /^(\d+)\s*:\s*(\d+)$/.exec(s)
  if (colon) return `${Number(colon[1])}:${Number(colon[2])}`
  const x = /^(\d+)\s*[x×*]\s*(\d+)$/i.exec(s)
  if (!x || Number(x[1]) === 0 || Number(x[2]) === 0) return ''
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
  const g = gcd(Number(x[1]), Number(x[2]))
  return `${Number(x[1]) / g}:${Number(x[2]) / g}`
}

function drawPrompt(prompt: string, n: number, size: string): string {
  const count = Math.min(Math.max(1, Math.floor(n) || 1), 4)
  const ratio = ratioOf(size)
  return `请用你的图片生成工具，按下面的描述生成 ${count} 张图片${ratio === '' ? '' : `，画面比例 ${ratio}`}。只生成图片：不要写文件、不要运行代码、不要搜索，图片生成后就结束，不用再做别的。\n\n描述：\n${prompt.trim()}`
}

/**
 * Run one prompt through the real desktop app. Every call opens a new 工作任务
 * on 云电脑; the returned text/reasoning are already the final rendered reply.
 */
export async function desktopChat(prompt: string, options: DesktopChatOptions = {}): Promise<DesktopRead> {
  return askDesktop(prompt, options)
}

/** Ask Doubao's own Seedream image tool through a desktop 工作任务. */
export async function desktopDraw(prompt: string, options: { n?: number; size?: string; signal?: AbortSignal } = {}): Promise<{ images: { url: string }[]; text: string }> {
  const n = Math.min(Math.max(1, Math.floor(Number(options.n) || 1)), 4)
  const read = await askDesktop(drawPrompt(prompt, n, options.size ?? ''), {
    model: '自动', ...(options.signal === undefined ? {} : { signal: options.signal }), images: true,
  })
  return { images: read.images.map(url => ({ url })), text: read.text }
}
