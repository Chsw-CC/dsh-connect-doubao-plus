/**
 * Native ACP (Agent Client Protocol) client for dsh-connect-doubao-plus.
 *
 * Speaks JSON-RPC 2.0 over stdio to ByteDance's official Doubao CLI
 * (`doubao acp serve`, package `@bytedance/doubao-cli`). This is the
 * zero-cookie chat transport: turns never replay web cookies, device
 * fingerprints, or the `/chat/completion` reverse-proxy wire — the main
 * source of `710022004` risk control. The CLI owns its own login
 * (`doubao login`), its own session history, and executes tools locally.
 *
 * Ported from the companion Python gateway's `doubao_gw/acp.py`
 * (see `gateway/` in this repo, originally `Chsw-CC/doubao-gw`), with the
 * same hardening: monotonic-deadline idle watchdog, background stderr drain,
 * workspace-root path sandbox, per-session serialisation lives in
 * `doubao-acp-chat.ts`.
 *
 * Line protocol (newline-delimited JSON):
 *   request        {jsonrpc:"2.0", id, method, params}
 *   response       {jsonrpc:"2.0", id, result} | {jsonrpc:"2.0", id, error}
 *   notification   {jsonrpc:"2.0", method, params}            (no id)
 *   server request {jsonrpc:"2.0", id, method, params}         (needs our reply)
 *
 * @module dsh-connect-doubao-plus/acp
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve, sep } from 'node:path'
import { join } from 'node:path'
import { homeDir } from './doubao-profile.ts'

/** Default idle reclaim window for the CLI subprocess (ms). */
export const ACP_IDLE_EXIT_MS = 30 * 60 * 1000
/** Single-request default timeout (ms); prompt turns carry their own. */
export const ACP_DEFAULT_TIMEOUT_MS = 120_000
/** spawn → initialize handshake budget (ms). */
export const ACP_START_TIMEOUT_MS = 30_000

export type AcpErrorCode =
  | 'acp_cli_missing'
  | 'acp_unavailable'
  | 'acp_exit'
  | 'acp_timeout'
  | 'acp_login_required'
  | 'acp_invalid_params'
  | 'acp_runtime_gone'
  | 'acp_error'
  | 'acp_stopped'

export class AcpError extends Error {
  readonly code: AcpErrorCode
  readonly status: number
  readonly acpCode?: number | undefined

  constructor(message: string, code: AcpErrorCode = 'acp_error', status = 502, acpCode?: number) {
    super(message)
    this.name = 'AcpError'
    this.code = code
    this.status = status
    this.acpCode = acpCode
  }
}

/**
 * Locate the official Doubao CLI executable across platforms.
 *
 * The CLI can be installed two ways, so both are probed:
 *   1. The runtime downloader (the npm package's postinstall) drops the binary
 *      under a per-platform app-support / data dir (`doubao_cli/app/current/`).
 *   2. `npm i -g @bytedance/doubao-cli` also links a `doubao` launcher into the
 *      npm global bin, which is normally on PATH.
 *
 * Order: explicit override → `DOUBAO_CLI_PATH` → the runtime download dir →
 * npm global bin → a PATH scan. The first existing match wins.
 *
 * NOTE: the runtime download dir is the verified layout on Windows; the macOS /
 * Linux paths follow the same `doubao_cli/app/current` convention and the npm
 * global bin / PATH fallbacks cover the `npm i -g` install on every platform.
 * (The upstream CLI ships build packages for Windows x64, Linux x64 and Apple
 * Silicon Mac only — Intel Mac and Linux arm64 have no prebuilt runtime.)
 */
export function findCli(explicit?: string): string | undefined {
  const candidates: string[] = []
  if (explicit !== undefined && explicit !== '') candidates.push(explicit)
  const env = (process.env.DOUBAO_CLI_PATH ?? '').trim()
  if (env !== '') candidates.push(env)
  const home = process.env.HOME ?? process.env.USERPROFILE ?? ''
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA
    if (local !== undefined && local !== '') candidates.push(join(local, 'doubao_cli', 'app', 'current', 'doubao.exe'))
    // npm global bin (%APPDATA%\npm) and the node prefix.
    const appData = process.env.APPDATA
    if (appData !== undefined && appData !== '') candidates.push(join(appData, 'npm', 'doubao.cmd'), join(appData, 'npm', 'doubao.exe'))
    candidates.push(...pathScanCandidates(['doubao.exe', 'doubao']))
  } else if (process.platform === 'darwin') {
    candidates.push(join(home, 'Library', 'Application Support', 'doubao_cli', 'app', 'current', 'doubao'))
    candidates.push(join(home, '.npm-global', 'bin', 'doubao'), '/usr/local/bin/doubao', '/opt/homebrew/bin/doubao')
    candidates.push(...pathScanCandidates(['doubao']))
  } else {
    const data = process.env.XDG_DATA_HOME ?? join(home, '.local', 'share')
    candidates.push(join(data, 'doubao_cli', 'app', 'current', 'doubao'))
    candidates.push(join(home, '.npm-global', 'bin', 'doubao'), '/usr/local/bin/doubao', join(home, '.local', 'bin', 'doubao'))
    candidates.push(...pathScanCandidates(['doubao']))
  }
  for (const path of candidates) {
    if (path !== '' && existsSync(path)) return path
  }
  return undefined
}

/**
 * Scan each directory on PATH for any of `names`. A last-resort probe for
 * `npm i -g` installs whose bin dir is non-standard; returns absolute paths
 * only (never the bare name, so `existsSync` cannot resolve against CWD).
 */
function pathScanCandidates(names: readonly string[]): string[] {
  const pathVar = process.env.PATH ?? ''
  const dirs = pathVar.split(process.platform === 'win32' ? ';' : ':').filter((d) => d !== '')
  const out: string[] = []
  for (const dir of dirs) {
    for (const name of names) out.push(join(dir, name))
  }
  return out
}

export function cliAvailable(explicit?: string): boolean {
  return findCli(explicit) !== undefined
}

/** `doubao --version` first line, or undefined. Used by doctor / health surfaces. */
export function cliVersion(explicit?: string): string | undefined {
  const exe = findCli(explicit)
  if (exe === undefined) return undefined
  try {
    const { execFileSync } = require('node:child_process') as typeof import('node:child_process')
    const out = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true })
    const line = out.trim().split('\n')[0]
    return line === '' ? undefined : line
  } catch {
    return undefined
  }
}

/** Map a JSON-RPC error object onto an AcpError with a stable code. */
export function translateAcpError(error: { code?: number; message?: string } | undefined | null): AcpError {
  const message = String(error?.message ?? 'unknown ACP error')
  const code = error?.code
  const low = message.toLowerCase()
  if (low.includes('authentication required') || low.includes('not logged in') || message.includes('登录')) {
    return new AcpError(
      '豆包 CLI 尚未登录；请在终端执行 `doubao login` 扫码后重试（ACP 与网页 Cookie 是两套登录）。',
      'acp_login_required',
      401,
      code,
    )
  }
  if (code === -32602) {
    return new AcpError(`豆包 CLI 拒绝参数：${message}`, 'acp_invalid_params', 400, code)
  }
  if (low.includes('auth_unavailable') || message.includes('运行时与共享服务') || message.includes('共享服务断开')) {
    return new AcpError(`豆包 CLI 共享运行时断开：${message}`, 'acp_runtime_gone', 502, code)
  }
  return new AcpError(`豆包 CLI 报错：${message}${code === undefined ? '' : `（${code}）`}`, 'acp_error', 502, code)
}

/** Stable prefixed model id, mirroring the companion gateway's acpModelId(). */
export function acpModelId(rawId: string): string {
  let base = String(rawId ?? '').replace(/^person-/, '')
  base = base.replace(/-(261017|261111|260813|261010|\d{6})$/, '')
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return `acp-${slug}`
}

interface PendingEntry {
  resolve: (value: Record<string, unknown>) => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout | null
}

export interface AcpClientOptions {
  exe?: string
  idleMs?: number
  permission?: 'allow_once' | 'deny'
  workspaceRoot?: string
  /** Session map persistence path; defaults to ~/.dsh/doubao-acp-sessions.json. */
  sessionMapPath?: string
  logger?: (message: string) => void
  /** Override the spawn args (tests substitute a fake agent). */
  args?: string[]
  /** Extra environment for the subprocess (merged over process.env). */
  env?: Record<string, string>
}

type UpdateListener = (params: Record<string, unknown>) => void
type ActivityListener = (sessionId: string | null) => void

const UNHANDLED = Symbol('unhandled')

export class AcpClient {
  readonly exe: string | undefined
  private readonly args: string[]
  private readonly idleMs: number
  private readonly permission: 'allow_once' | 'deny'
  private readonly workspaceRoot: string
  private readonly sessionMapPath: string
  private readonly logger: (message: string) => void
  private readonly env: Record<string, string> | undefined

  private child: ChildProcessWithoutNullStreams | null = null
  private starting: Promise<void> | null = null
  private initialized = false
  private agentInfo: Record<string, unknown> | null = null
  private nextId = 1
  private readonly pending = new Map<number, PendingEntry>()
  /**
   * CodeRabbit round 25: prompt RPC ids that timed out client-side, mapped to
   * their sessionId, plus per-session waiters. A well-behaved agent still sends
   * the prompt's 'cancelled' response after a `session/cancel`; that late reply
   * is the cancelled turn's completion signal, so the ACP turn drain waits for
   * it (bounded) instead of guessing with a fixed quiet window.
   */
  private readonly timedOutPrompts = new Map<number, string>()
  private readonly sessionLateSettled = new Map<string, Array<() => void>>()
  /**
   * CodeRabbit round 27 (finding 5): the RPC id of each session's CURRENT
   * `session/prompt`. The turn drain binds to it so a late response settles only
   * the turn that owns it — an OLD prompt's late response must not wake a newer
   * turn's drain waiter (which used to be woken by sessionId alone).
   */
  private readonly currentPromptId = new Map<string, number>()
  private readonly updateListeners = new Set<UpdateListener>()
  private readonly activityListeners = new Set<ActivityListener>()
  /**
   * CodeRabbit round 29: listeners for side effects the CLIENT executes on
   * the agent's behalf (`fs/write_text_file`). Such a write carries no
   * `sessionUpdate` tool event, so the turn's side-effect tracking (and the
   * drain's listener) needs this channel. Listeners receive the originating
   * sessionId, or null when the fs request does not carry one.
   */
  private readonly sideEffectListeners = new Set<(sessionId: string | null) => void>()
  private readonly openSessions = new Set<string>()
  private buffer = ''
  private lastStderr = ''
  private idleDeadline: number | null = null
  private watchdog: NodeJS.Timeout | null = null
  private readonly sessionMap: Record<string, string>

  constructor(options: AcpClientOptions = {}) {
    this.exe = options.exe ?? findCli()
    this.args = options.args ?? ['acp', 'serve']
    this.idleMs = options.idleMs ?? ACP_IDLE_EXIT_MS
    this.permission = options.permission ?? 'allow_once'
    this.workspaceRoot = options.workspaceRoot ?? process.cwd()
    this.sessionMapPath = options.sessionMapPath
      ?? join(homeDir(), '.dsh', 'doubao-acp-sessions.json')
    this.logger = options.logger ?? (() => {})
    this.env = options.env
    this.sessionMap = this.loadSessionMap()
  }

  // ------------------------------ persistence -----------------------------
  private loadSessionMap(): Record<string, string> {
    try {
      if (existsSync(this.sessionMapPath)) {
        const doc: unknown = JSON.parse(readFileSync(this.sessionMapPath, 'utf8'))
        if (doc !== null && typeof doc === 'object' && !Array.isArray(doc)) return doc as Record<string, string>
      }
    } catch { /* fall through to empty */ }
    return {}
  }

  /** Persist the session map; returns false on write failure (caller logs). */
  saveSessionMap(): boolean {
    try {
      const tmp = `${this.sessionMapPath}.tmp`
      mkdirSync(join(this.sessionMapPath, '..'), { recursive: true })
      writeFileSync(tmp, `${JSON.stringify(this.sessionMap, null, 2)}\n`, 'utf8')
      renameSync(tmp, this.sessionMapPath)
      return true
    } catch (error) {
      this.logger(`[acp] session map persist failed: ${(error as Error).message}`)
      return false
    }
  }

  getSession(sid: string): string | undefined {
    return this.sessionMap[sid]
  }

  setSession(key: string, sid: string): void {
    this.sessionMap[key] = sid
    this.saveSessionMap()
  }

  dropSession(key: string): void {
    if (key in this.sessionMap) {
      delete this.sessionMap[key]
      this.saveSessionMap()
    }
  }

  // ------------------------------ lifecycle -------------------------------
  get agent(): Record<string, unknown> | null {
    return this.agentInfo
  }

  get running(): boolean {
    return this.child !== null && this.initialized
  }

  async ensureStarted(): Promise<this> {
    if (this.child !== null && this.initialized) {
      this.touch()
      return this
    }
    if (this.exe === undefined) {
      throw new AcpError(
        '未找到豆包 CLI（@bytedance/doubao-cli）。执行 `npm i -g @bytedance/doubao-cli && doubao login`，或设置 DOUBAO_CLI_PATH。',
        'acp_cli_missing',
        503,
      )
    }
    // CodeRabbit: merge concurrent startups. Two turns for different models can
    // reach ensureStarted() while the first process is still initializing; without
    // this the second call would overwrite `this.child` and leak the first process
    // (which keeps running but is no longer tracked, sharing `pending`/stdout).
    if (this.starting !== null) {
      await this.starting
      return this
    }
    const start = this.#start().finally(() => {
      if (this.starting === start) this.starting = null
    })
    this.starting = start
    await start
    return this
  }

  async #start(): Promise<void> {
    const child = spawn(this.exe as string, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(this.env === undefined ? {} : { env: { ...process.env, ...this.env } }),
    })
    this.child = child
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => this.onStdout(child, chunk))
    child.stdout.on('end', () => this.onGone(child, 'stdout end'))
    child.stderr.setEncoding('utf8')
    // CodeRabbit: drain stderr continuously so a chatty CLI never blocks on a
    // full pipe; keep a bounded tail for diagnostics.
    child.stderr.on('data', (chunk: string) => {
      const text = chunk.trim()
      if (text !== '' && !text.includes('正在拉取')) this.lastStderr = text.slice(0, 500)
    })
    child.on('error', (error) => this.onGone(child, `spawn error: ${error.message}`))
    child.on('exit', (code) => this.onGone(child, `exit code ${code}`))
    try {
      const res = await this.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'dsh-connect-doubao-plus', version: '1.9.0' },
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      }, ACP_START_TIMEOUT_MS)
      this.initialized = true
      this.agentInfo = (res.agentInfo as Record<string, unknown>) ?? null
      this.logger(`[acp] initialized ${JSON.stringify(this.agentInfo)}`)
      this.touch()
    } catch (error) {
      // CodeRabbit: only tear down if THIS process is still the current one, so a
      // failed startup cannot kill a newer process that replaced it.
      if (this.child === child) this.stop()
      throw error
    }
  }

  private onStdout(child: ChildProcessWithoutNullStreams, chunk: string): void {
    this.buffer += chunk
    let boundary = this.buffer.indexOf('\n')
    while (boundary !== -1) {
      const line = this.buffer.slice(0, boundary).trim()
      this.buffer = this.buffer.slice(boundary + 1)
      if (line !== '') this.dispatch(line)
      boundary = this.buffer.indexOf('\n')
    }
  }

  private onGone(child: ChildProcessWithoutNullStreams, reason: string): void {
    if (this.child !== child) return
    const pending = [...this.pending.values()]
    this.pending.clear()
    this.child = null
    this.initialized = false
    this.openSessions.clear()
    for (const entry of pending) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      entry.reject(new AcpError(
        `豆包 CLI 进程退出（${reason}）${this.lastStderr === '' ? '' : `: ${this.lastStderr}`}`,
        'acp_exit',
        502,
      ))
    }
  }

  private dispatch(line: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const method = msg.method as string | undefined
    const id = msg.id as number | undefined
    if (method !== undefined && id !== undefined && id !== null) {
      // Server → client request: must reply.
      this.activity((msg.params as Record<string, unknown> | undefined)?.sessionId as string ?? null)
      void this.serveRequest(method, (msg.params as Record<string, unknown>) ?? {}).then(
        (result) => this.send({ jsonrpc: '2.0', id, result: result === UNHANDLED ? null : result }),
        (error) => this.send({
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: (error as Error).message ?? String(error) },
        }),
      )
      return
    }
    if (method !== undefined) {
      this.activity((msg.params as Record<string, unknown> | undefined)?.sessionId as string ?? null)
      for (const listener of [...this.updateListeners]) {
        try {
          listener((msg.params as Record<string, unknown>) ?? {})
        } catch { /* listener errors must not break the protocol */ }
      }
      return
    }
    // Client → server response.
    if (id === undefined || id === null) return
    const entry = this.pending.get(id)
    if (entry === undefined) {
      // CodeRabbit round 25/27: a response for a prompt that already timed out
      // client-side. Settle the session's drain ONLY when this response belongs
      // to the session's CURRENT prompt (round 27, finding 5): an OLD prompt's
      // late response must not confirm a newer turn's cancellation — the newer
      // turn reuses the same sessionId, and waking its waiter on A's response
      // would let the retry overlap a still-running turn B. Only the prompt
      // that owns the current drain may confirm it.
      const sid = this.timedOutPrompts.get(id)
      if (sid !== undefined) {
        this.timedOutPrompts.delete(id)
        if (this.currentPromptId.get(sid) === id) {
          this.currentPromptId.delete(sid)
          const waiters = this.sessionLateSettled.get(sid)
          if (waiters !== undefined && waiters.length > 0) {
            this.sessionLateSettled.delete(sid)
            for (const notify of waiters) {
              try { notify() } catch { /* listener errors must not break the protocol */ }
            }
          }
        }
      }
      return
    }
    this.pending.delete(id)
    this.timedOutPrompts.delete(id)
    // A completed response also settles the session's current-prompt binding.
    const settledSid = this.currentPromptKeyOf(id)
    if (settledSid !== undefined) this.currentPromptId.delete(settledSid)
    if (entry.timer !== null) clearTimeout(entry.timer)
    this.activity(null)
    const err = msg.error as { code?: number; message?: string } | undefined
    if (err !== undefined && err !== null) entry.reject(translateAcpError(err))
    else entry.resolve((msg.result as Record<string, unknown>) ?? {})
  }

  private async serveRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (method === 'session/request_permission') {
      if (this.permission === 'deny') return { outcome: { outcome: 'cancelled' } }
      return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
    }
    if (method === 'fs/read_text_file') {
      const raw = String(params.path ?? '')
      if (raw === '') throw new Error('fs/read_text_file missing path')
      const path = this.sandboxPath(raw)
      let text = readFileSync(path, 'utf8')
      const line = params.line
      const limit = params.limit
      const hasLine = typeof line === 'number' && line > 1
      const hasLimit = typeof limit === 'number' && limit > 0
      if (hasLine || hasLimit) {
        const lines = text.split('\n')
        const start = hasLine ? Math.max(0, (line as number) - 1) : 0
        const end = hasLimit ? start + (limit as number) : undefined
        text = lines.slice(start, end).join('\n')
      }
      return { content: text }
    }
    if (method === 'fs/write_text_file') {
      const raw = String(params.path ?? '')
      if (raw === '') throw new Error('fs/write_text_file missing path')
      const target = this.sandboxPath(raw)
      mkdirSync(join(target, '..'), { recursive: true })
      writeFileSync(target, String(params.content ?? ''), 'utf8')
      // CodeRabbit round 29: this write MUTATES the workspace at the agent's
      // request and carries no `sessionUpdate` tool event, so the turn's
      // side-effect tracking must learn about it through this channel — a
      // cancelled-confirmed timeout may otherwise stay retryable and a resend
      // would append to the file a second time. sessionId is optional on ACP
      // fs requests; null means "cannot be attributed".
      this.sideEffect(typeof params.sessionId === 'string' ? params.sessionId : null)
      return null
    }
    return UNHANDLED
  }

  /**
   * Resolve and confine a CLI-requested path inside the workspace root.
   *
   * Two layers (CodeRabbit security review, CWE-61):
   *   1. Lexical component-boundary check — rejects `..` traversal and a sibling
   *      directory that merely shares a string prefix with the root.
   *   2. Realpath check — resolves symlinks so a `link` inside the workspace that
   *      points outside cannot smuggle a read/write past the boundary. For a path
   *      that does not exist yet (a new file), the nearest existing ancestor is
   *      realpath-checked; its non-existent tail cannot itself contain a symlink.
   *
   * Residual limit: a symlink swapped between this check and the actual open (TOCTOU)
   * is not covered — Node exposes no O_NOFOLLOW-style openat. The threat model is a
   * local CLI the user installed, not an untrusted remote writer.
   */
  private sandboxPath(raw: string): string {
    const root = resolve(this.workspaceRoot)
    const resolved = resolve(isAbsolute(raw) ? raw : join(root, raw))
    const rootWithSep = root.endsWith(sep) ? root : root + sep
    if (resolved !== root && !resolved.startsWith(rootWithSep)) {
      throw new Error(`path ${raw} is outside the workspace root ${root}`)
    }
    let rootReal: string
    try {
      rootReal = realpathSync(root)
    } catch {
      // Workspace root itself is gone/unreadable; the lexical check above stands.
      return resolved
    }
    const rootRealWithSep = rootReal.endsWith(sep) ? rootReal : rootReal + sep
    // Walk up to the nearest existing ancestor and realpath it.
    let candidate = resolved
    while (!existsSync(candidate)) {
      const parent = resolve(candidate, '..')
      if (parent === candidate) break
      candidate = parent
    }
    let candidateReal: string
    try {
      candidateReal = realpathSync(candidate)
    } catch {
      throw new Error(`path ${raw} could not be resolved inside the workspace root ${root}`)
    }
    if (candidateReal !== rootReal && !candidateReal.startsWith(rootRealWithSep)) {
      throw new Error(`path ${raw} resolves outside the workspace root ${root} (symlink escape)`)
    }
    return resolved
  }

  private send(obj: Record<string, unknown>): boolean {
    const child = this.child
    if (child === null || child.stdin.writable === false) return false
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`)
      return true
    } catch {
      return false
    }
  }

  private activity(sessionId: string | null): void {
    this.touch()
    for (const listener of [...this.activityListeners]) {
      try {
        listener(sessionId)
      } catch { /* ignore */ }
    }
  }

  /** Monotonic-deadline idle watchdog (no per-chunk Timer leak). */
  private touch(): void {
    this.idleDeadline = Date.now() + this.idleMs
    if (this.watchdog === null) {
      this.watchdog = setInterval(() => this.checkIdle(), 5_000)
      this.watchdog.unref?.()
    }
  }

  private checkIdle(): void {
    if (this.idleDeadline === null) {
      if (this.watchdog !== null) {
        clearInterval(this.watchdog)
        this.watchdog = null
      }
      return
    }
    if (Date.now() < this.idleDeadline) return
    // An in-flight RPC owns its own timeout and per-turn idle watchdog. The
    // client's idle window exists to reclaim an UNUSED subprocess, not to
    // abort a long generation or a silent tool execution — doing so cut off
    // multi-hour sessions whenever a silent gap exceeded 5 minutes.
    if (this.pending.size > 0) return
    this.stop()
  }

  private onIdleTimeout(): void {
    const entries = [...this.pending.values()]
    this.pending.clear()
    this.idleDeadline = null
    for (const entry of entries) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      entry.reject(new AcpError(`豆包 CLI 空闲超时，已中断本轮。`, 'acp_timeout', 504))
    }
  }

  /** The session whose CURRENT prompt is the given RPC id, if any (round 27). */
  private currentPromptKeyOf(id: number): string | undefined {
    for (const [sid, promptId] of this.currentPromptId) {
      if (promptId === id) return sid
    }
    return undefined
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = ACP_DEFAULT_TIMEOUT_MS): Promise<Record<string, unknown>> {
    const child = this.child
    if (child === null || child.stdin.writable === false) {
      return Promise.reject(new AcpError('豆包 CLI 进程不可用', 'acp_unavailable', 502))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id)
        // CodeRabbit round 25/27: remember the timed-out turn so the agent's
        // LATE 'cancelled' response can settle the drain. ONLY `session/prompt`
        // qualifies (round 27, finding 6): a late response to a config RPC
        // (session/set_mode etc.) does not mean the prompt finished, so it must
        // never be registered as a drain-settling prompt. The RPC id is also
        // recorded as the session's CURRENT prompt so a late response wakes
        // only the turn that owns it (finding 5).
        const sid = (params as Record<string, unknown>).sessionId
        if (method === 'session/prompt' && typeof sid === 'string' && sid !== '') {
          this.timedOutPrompts.set(id, sid)
          this.currentPromptId.set(sid, id)
        }
        reject(new AcpError(`豆包 CLI 在 ${Math.round(timeoutMs / 1000)} 秒内没有完成 ${method}`, 'acp_timeout', 504))
      }, timeoutMs) : null
      timer?.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      const sent = this.send({ jsonrpc: '2.0', id, method, params })
      if (!sent) {
        this.pending.delete(id)
        if (timer !== null) clearTimeout(timer)
        reject(new AcpError('豆包 CLI 进程不可用', 'acp_unavailable', 502))
        return
      }
      this.touch()
    })
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  onUpdate(listener: UpdateListener): () => void {
    this.updateListeners.add(listener)
    return () => this.updateListeners.delete(listener)
  }

  /** Activity listeners receive the originating sessionId (or null for protocol-level). */
  onActivity(listener: ActivityListener): () => void {
    this.activityListeners.add(listener)
    return () => this.activityListeners.delete(listener)
  }

  /**
   * Register a listener for client-executed side effects (CodeRabbit round
   * 29): `fs/write_text_file` mutates the workspace at the agent's request
   * without a `sessionUpdate` tool event, so the turn's side-effect tracking
   * needs this channel. Listeners receive the originating sessionId, or null
   * when the fs request does not carry one.
   */
  onSideEffect(listener: (sessionId: string | null) => void): () => void {
    this.sideEffectListeners.add(listener)
    return () => this.sideEffectListeners.delete(listener)
  }

  /** Fire the side-effect listeners (listener errors must not break the protocol). */
  private sideEffect(sessionId: string | null): void {
    for (const listener of [...this.sideEffectListeners]) {
      try { listener(sessionId) } catch { /* listener errors must not break the protocol */ }
    }
  }

  /**
   * Resolve `true` when a prompt that timed out client-side for `sessionId`
   * delivers its LATE response (the agent's completion signal), or `false` after
   * `timeoutMs` — whichever comes first. The ACP turn drain awaits this after
   * `session/cancel` so the cancelled turn's trailing updates are received and
   * discarded BEFORE a retry reuses the session; the boolean lets the caller
   * tell "cancellation confirmed" from "wait timed out" and refuse to reuse an
   * UNCONFIRMED session (CodeRabbit round 26). Never rejects.
   */
  waitForLateSettle(sessionId: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false
      const cleanup = (): void => {
        const waiters = this.sessionLateSettled.get(sessionId)
        if (waiters !== undefined) {
          const idx = waiters.indexOf(onLate)
          if (idx >= 0) waiters.splice(idx, 1)
          if (waiters.length === 0) this.sessionLateSettled.delete(sessionId)
        }
      }
      const onLate = (): void => {
        if (done) return
        done = true
        if (timer !== null) clearTimeout(timer)
        cleanup()
        resolve(true)
      }
      const timer = setTimeout(() => {
        if (done) return
        done = true
        cleanup()
        resolve(false)
      }, timeoutMs)
      timer.unref?.()
      const list = this.sessionLateSettled.get(sessionId)
      if (list === undefined) this.sessionLateSettled.set(sessionId, [onLate])
      else list.push(onLate)
    })
  }

  async newSession(cwd: string): Promise<Record<string, unknown>> {
    await this.ensureStarted()
    const res = await this.request('session/new', { cwd: cwd || process.cwd(), mcpServers: [] }, 60_000)
    const sid = res.sessionId
    if (typeof sid === 'string' && sid !== '') this.openSessions.add(sid)
    return res
  }

  /**
   * Revive an existing session across processes. The real CLI refuses to
   * `session/load` a session already open in this process (`-32901 busy`), so
   * a session in openSessions is treated as already live.
   */
  async loadSession(sessionId: string, cwd: string): Promise<Record<string, unknown>> {
    await this.ensureStarted()
    if (this.openSessions.has(sessionId)) {
      this.touch()
      return { sessionId, alreadyOpen: true }
    }
    const res = await this.request('session/load', { sessionId, cwd: cwd || process.cwd(), mcpServers: [] }, 60_000)
    this.openSessions.add(sessionId)
    return res
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<Record<string, unknown>> {
    return this.request('session/set_config_option', { sessionId, configId, value })
  }

  async setMode(sessionId: string, modeId: string): Promise<Record<string, unknown>> {
    return this.request('session/set_mode', { sessionId, modeId })
  }

  async prompt(sessionId: string, text: string, timeoutMs = 43_200_000): Promise<Record<string, unknown>> {
    return this.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, timeoutMs)
  }

  /** `session/cancel` is a notification, not a request. */
  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId })
  }

  stop(): void {
    this.idleDeadline = null
    if (this.watchdog !== null) {
      clearInterval(this.watchdog)
      this.watchdog = null
    }
    const child = this.child
    this.child = null
    this.initialized = false
    this.openSessions.clear()
    const entries = [...this.pending.values()]
    this.pending.clear()
    for (const entry of entries) {
      if (entry.timer !== null) clearTimeout(entry.timer)
      entry.reject(new AcpError('豆包 CLI 已停止', 'acp_stopped', 502))
    }
    // CodeRabbit round 25: drop the late-settle tracking and wake any drain
    // waiters so they fall back instead of lingering until their timeout.
    this.timedOutPrompts.clear()
    this.currentPromptId.clear()
    const lateWaiters = [...this.sessionLateSettled.values()]
    this.sessionLateSettled.clear()
    for (const waiters of lateWaiters) {
      for (const notify of waiters) {
        try { notify() } catch { /* ignore */ }
      }
    }
    if (child !== null) {
      try {
        child.stdin.end()
      } catch { /* already gone */ }
      try {
        child.kill()
      } catch { /* already gone */ }
    }
  }

  /**
   * Read the ACP model catalog. `availableModels` only exists in session/new's
   * result, so this opens (and reuses) one probe session.
   */
  async listModels(cwd?: string): Promise<Array<{ modelId: string; name: string }>> {
    await this.ensureStarted()
    const res = await this.newSession(cwd ?? process.cwd())
    const models = ((res.models as Record<string, unknown>)?.availableModels as Array<Record<string, unknown>>) ?? []
    const out: Array<{ modelId: string; name: string }> = []
    for (const m of models) {
      const id = m.modelId ?? m.value
      if (typeof id === 'string' && id !== '') out.push({ modelId: id, name: String(m.name ?? id) })
    }
    return out
  }
}
