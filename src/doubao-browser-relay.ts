/**
 * Official-browser request relay.
 *
 * The QR login proves the account to Doubao, but it does not make a Node fetch
 * look like the official web client. This module deliberately does NOT build a
 * chat request or reproduce a_bogus: it asks the official page to send the turn
 * itself, then reads the response stream that page produced.
 *
 * Current scope: ordinary chat. Task mode keeps its existing local-tool path.
 * The official page chooses its own model and signs the request. IO.read drains
 * the resulting CDP body stream until the terminal SSE event; the existing SSE
 * parser still handles every frame afterwards.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browserProfileDir, findBrowser, openSocket, type SocketLike } from './doubao-auth-browser.ts'
import { homeDir } from './doubao-profile.ts'

const DEFAULT_PORT = 9333
const DEFAULT_TIMEOUT_MS = 120_000
const CHAT_PATH = '/chat/completion'
const CHAT_URL = 'https://www.doubao.com/chat/'

interface RelayConfig {
  enabled?: boolean
  port?: number
  timeoutMs?: number
}

interface RelayOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** Test/alternate debug endpoint; production uses the configured port. */
  port?: number
}

interface CdpTarget {
  type?: string
  url?: string
  webSocketDebuggerUrl?: string
}

interface CdpMessage {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: { message?: string }
}

function config(): RelayConfig {
  try {
    const path = join(homeDir(), '.dsh', 'doubao-browser-relay.json')
    return JSON.parse(readFileSync(path, 'utf8')) as RelayConfig
  } catch {
    return {}
  }
}

/**
 * Whether the official page could serve a turn at all right now.
 *
 * A Chromium alone is not enough: an empty profile opens a signed-out page, and
 * every relayed turn would end in a login wall instead of a reply. The cookie
 * database is the cheap on-disk evidence that this profile has signed in at
 * least once (Chrome keeps it under Default/Network since v96, Default before).
 */
export function browserRelayAvailable(): boolean {
  try {
    if (findBrowser() === undefined) return false
    const root = browserProfileDir()
    return existsSync(join(root, 'Default', 'Network', 'Cookies'))
      || existsSync(join(root, 'Default', 'Cookies'))
  } catch {
    return false
  }
}

/** Open the official page so a human can clear the challenge. Returns its URL. */
export async function openOfficialChat(port?: number): Promise<string> {
  const target = await ensureChatTarget(port ?? config().port ?? DEFAULT_PORT)
  return target.url ?? CHAT_URL
}

/** Read per request so the user can switch the relay without rebuilding. */
export function browserRelayEnabled(): boolean {
  // Explicit environment wins over the local file, which also keeps mocked
  // upstream tests isolated from a developer's real browser profile.
  if (process.env.DSH_DOUBAO_BROWSER_RELAY === '0') return false
  if (process.env.DSH_DOUBAO_BROWSER_RELAY === '1') return true
  return config().enabled === true
}

class Cdp {
  private nextId = 0
  private readonly pending = new Map<number, {
    resolve: (result: Record<string, unknown>) => void
    reject: (error: Error) => void
  }>()
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>()

  private constructor(private readonly socket: SocketLike) {
    socket.addEventListener('message', (raw: unknown) => {
      const data = (raw as { data?: unknown }).data
      if (typeof data !== 'string') return
      let message: CdpMessage
      try { message = JSON.parse(data) as CdpMessage } catch { return }
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id)
        if (pending === undefined) return
        this.pending.delete(message.id)
        if (message.error !== undefined) pending.reject(new Error(message.error.message ?? 'CDP error'))
        else pending.resolve(message.result ?? {})
        return
      }
      if (message.method === undefined) return
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params ?? {})
      }
    })
    socket.addEventListener('error', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('CDP socket error'))
      this.pending.clear()
    })
  }

  static async open(url: string): Promise<Cdp> {
    const socket = openSocket(url)
    if (socket === undefined) throw new Error('this Node build has no global WebSocket')
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve())
      socket.addEventListener('error', () => reject(new Error('cannot connect to the official browser over CDP')))
    })
    return new Cdp(socket)
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++this.nextId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    const listeners = this.listeners.get(method) ?? new Set()
    listeners.add(listener)
    this.listeners.set(method, listeners)
    return () => { listeners.delete(listener) }
  }

  close(): void {
    for (const pending of this.pending.values()) pending.reject(new Error('CDP socket closed'))
    this.pending.clear()
    this.socket.close()
  }
}

let browserProcess: ChildProcess | undefined
let relayQueue: Promise<unknown> = Promise.resolve()

function abortError(): Error {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw abortError()
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  throwIfAborted(signal)
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', aborted)
    resolve()
  }, ms)
  const aborted = (): void => {
    clearTimeout(timer)
    reject(abortError())
  }
  signal?.addEventListener('abort', aborted, { once: true })
})

/** Race an external operation against cancellation and always detach the listener. */
async function withAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal)
  if (signal === undefined) return operation
  let listener: (() => void) | undefined
  const cancelled = new Promise<never>((_, reject) => {
    listener = () => reject(abortError())
    signal.addEventListener('abort', listener, { once: true })
  })
  try {
    return await Promise.race([operation, cancelled])
  } finally {
    if (listener !== undefined) signal.removeEventListener('abort', listener)
  }
}

function debug(message: string): void {
  if (process.env.DSH_DOUBAO_RELAY_DEBUG !== '1') return
  try {
    appendFileSync(join(homeDir(), '.dsh', 'doubao-relay-debug.log'), `${new Date().toISOString()} ${message}\n`)
  } catch { /* diagnostics never break a turn */ }
}

async function listTargets(port: number): Promise<CdpTarget[]> {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(1500),
  })
  if (!response.ok) throw new Error(`CDP target list failed: HTTP ${response.status}`)
  return await response.json() as CdpTarget[]
}

async function ensureChatTarget(port: number, signal?: AbortSignal): Promise<CdpTarget> {
  throwIfAborted(signal)
  const find = async (): Promise<CdpTarget | undefined> => {
    const targets = await listTargets(port)
    return targets.find(target => target.type === 'page' && target.url?.includes('doubao.com'))
  }
  try {
    const existing = await withAbort(find(), signal)
    if (existing?.webSocketDebuggerUrl) return existing
  } catch (error) {
    throwIfAborted(signal)
    // No debuggable browser yet; launch the QR profile below.
    void error
  }

  if (browserProcess === undefined) {
    throwIfAborted(signal)
    const executable = findBrowser()
    if (executable === undefined) throw new Error('找不到 Chrome 或 Edge，无法启动官方浏览器')
    const child = spawn(executable, [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${browserProfileDir()}`,
      '--no-first-run',
      '--no-default-browser-check',
      CHAT_URL,
    ], { stdio: 'ignore' })
    browserProcess = child
    /**
     * Forget the handle when its process is gone.
     *
     * Without this the module keeps a dead ChildProcess forever: every later
     * relayed turn sees `browserProcess !== undefined`, skips the launch, and
     * polls a port nothing listens on — the browser fallback stayed broken until
     * the HOST restarted, long after the user reopened their browser.
     */
    const forget = (): void => { if (browserProcess === child) browserProcess = undefined }
    child.once('exit', forget)
    // `spawn` reports ENOENT / EACCES as an 'error' EVENT, and an unhandled one
    // is an uncaught exception in the host process — a plugin must not be able to
    // take the whole application down because a browser path went stale.
    child.once('error', forget)
    // The browser is a shared user-facing service, not a reason the plugin CLI
    // or host must stay alive after its own work has finished.
    child.unref()
  }

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const target = await withAbort(find(), signal)
      if (target?.webSocketDebuggerUrl) return target
    } catch (error) {
      throwIfAborted(signal)
      // Browser is still starting.
      void error
    }
    await sleep(400, signal)
  }
  throw new Error('官方浏览器调试端口未就绪；如果扫码浏览器已打开，请先关闭它再重试')
}

async function waitForComposer(cdp: Cdp, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await cdp.call('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]')
        if (!el) return false
        el.focus()
        return true
      })()`,
      returnByValue: true,
    })
    if ((result.result as { value?: unknown } | undefined)?.value === true) return
    await sleep(400)
  }
  throw new Error('官方页面没有找到对话输入框')
}

interface RelayTurn {
  response: Response
  /** Resolves once the body is fully delivered, failed, or cancelled. */
  finished: Promise<void>
}

/**
 * Submit through the page's own composer and capture the response it creates.
 *
 * The body is handed back as a LIVE stream, not a finished buffer. A relayed turn
 * measured 14–18 s, and buffering every byte until the terminal SSE event meant
 * the client stared at an empty bubble for all of it — the single largest
 * interaction cost of this path. Headers are still awaited first: they carry the
 * status and content type the caller validates before reading.
 */
async function relayOnce(prompt: string, options: RelayOptions): Promise<RelayTurn> {
  const cfg = config()
  const port = options.port ?? cfg.port ?? DEFAULT_PORT
  const timeoutMs = options.timeoutMs ?? cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const target = await ensureChatTarget(port, options.signal)
  if (!target.webSocketDebuggerUrl) throw new Error('官方页面没有 CDP 地址')
  const cdp = await Cdp.open(target.webSocketDebuggerUrl)

  let timer: ReturnType<typeof setTimeout> | undefined
  let abortListener: (() => void) | undefined
  let requestId: string | undefined
  let streamHandle: string | undefined
  let status = 200
  let statusText = ''
  let headers: Record<string, string> = {}
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined
  let closed = false
  let releaseFinished: () => void = () => {}
  const finished = new Promise<void>(resolve => { releaseFinished = resolve })

  /**
   * Backpressure gate for the CDP body pump.
   *
   * WHY. `IO.read` is a PULL api, but the pump below used to loop without
   * ever asking whether anyone downstream had consumed what it already
   * enqueued: a slow consumer (a paused Harness write, a client on a thin
   * link) left every 64 KiB chunk parked inside the ReadableStream, and the
   * page kept producing. The chat sink bounds the same situation at 4 MiB
   * via `maxQueuedBytes`, so the relay was the one path where a stalled
   * reader grew memory without limit.
   *
   * Now the pump parks on `desiredSize <= 0` until `pull` asks for more,
   * which is exactly the discipline the sink applies to its own queue.
   */
  let wantMore: (() => void) | undefined
  let wantMoreArmed = false
  const waitForPull = (): Promise<void> => {
    if (closed) return Promise.resolve()
    return new Promise<void>((resolve) => {
      wantMore = resolve
      wantMoreArmed = true
    })
  }
  /** Release a parked pump; also called from `cleanup` so it never hangs. */
  const signalPull = (): void => {
    if (!wantMoreArmed) return
    wantMoreArmed = false
    const resolve = wantMore
    wantMore = undefined
    resolve?.()
  }

  /** Close everything exactly once: the socket, the page stream, and the timer. */
  const cleanup = (): void => {
    if (closed) return
    closed = true
    if (timer !== undefined) clearTimeout(timer)
    if (abortListener !== undefined && options.signal !== undefined) {
      options.signal.removeEventListener('abort', abortListener)
    }
    // The page keeps its own connection; only our CDP socket and the body
    // stream handle are ours to release.
    if (streamHandle !== undefined) void cdp.call('IO.close', { handle: streamHandle }).catch(() => {})
    try { cdp.close() } catch { /* already gone */ }
    // A pump parked on backpressure must not outlive the turn.
    signalPull()
    releaseFinished()
  }

  let headersReady: (() => void) | undefined
  let headersFailed: ((error: Error) => void) | undefined
  const headersSeen = new Promise<void>((resolve, reject) => {
    headersReady = resolve
    headersFailed = reject
  })

  /** Terminal for this attempt, whichever half is live when it happens. */
  const failTurn = (error: Error): void => {
    if (closed) return
    debug(`fail ${error.message}`)
    if (controller !== undefined) {
      try { controller.error(error) } catch { /* already closed */ }
    } else {
      headersFailed?.(error)
    }
    cleanup()
  }

  // Response-stage interception leaves the request itself — including its
  // dynamic signature — untouched. Network.getResponseBody used to wait for
  // loadingFinished, which is too late for SSE connections that stay alive.
  const offPaused = cdp.on('Fetch.requestPaused', params => {
    if (requestId !== undefined) return
    requestId = String(params.requestId ?? '')
    status = typeof params.responseStatusCode === 'number' ? params.responseStatusCode : 200
    statusText = typeof params.responseStatusText === 'string' ? params.responseStatusText : ''
    const rawHeaders = params.responseHeaders
    if (Array.isArray(rawHeaders)) {
      for (const header of rawHeaders) {
        if (header && typeof header.name === 'string' && typeof header.value === 'string') {
          headers[header.name] = header.value
        }
      }
    } else if (rawHeaders && typeof rawHeaders === 'object') {
      headers = rawHeaders as Record<string, string>
    }
    debug(`paused request=${requestId} status=${status}`)
    headersReady?.()
  })
  const offFailed = cdp.on('Network.loadingFailed', params => {
    if (String(params.requestId ?? '') !== requestId) return
    failTurn(new Error(`官方浏览器请求失败：${String(params.errorText ?? 'unknown')}`))
  })

  /** Pull the page's SSE bytes and forward them as Chromium produces them. */
  const pump = async (): Promise<void> => {
    try {
      // Fetch.streamReceived is not delivered consistently across Chromium
      // versions. IO.read is the documented pull-based counterpart and works
      // for long-lived SSE responses as well as finite bodies.
      const taken = await cdp.call('Fetch.takeResponseBodyAsStream', { requestId })
      streamHandle = typeof taken.stream === 'string' ? taken.stream : undefined
      debug(`take stream=${String(taken.stream ?? '(none)')}`)
      if (streamHandle === undefined) throw new Error('CDP returned no response stream handle')
      let terminalTail = ''
      while (!closed) {
        const chunk = await cdp.call('IO.read', { handle: streamHandle, size: 65_536 })
        if (closed) return
        const encoded = chunk.base64Encoded === true
        const data = typeof chunk.data === 'string' ? chunk.data : ''
        const bytes = Buffer.from(data, encoded ? 'base64' : 'utf8')
        if (bytes.length > 0) {
          controller?.enqueue(new Uint8Array(bytes))
          terminalTail = (terminalTail + bytes.toString('utf8')).slice(-500)
          // Consumers that stopped reading must stop production too: park
          // here until `pull` (or `cleanup`) releases us.
          if ((controller?.desiredSize ?? 1) <= 0) await waitForPull()
          if (closed) return
        }
        const terminal = chunk.eof === true || /event:\s*(?:SSE_REPLY_END|STREAM_ERROR)/.test(terminalTail)
        debug(`chunk bytes=${bytes.length} eof=${String(chunk.eof === true)} terminal=${terminal}`)
        if (terminal) {
          try { controller?.close() } catch { /* already gone */ }
          cleanup()
          return
        }
      }
    } catch (error) { failTurn(error as Error) }
  }

  try {
    await cdp.call('Page.enable')
  } catch (error) { cleanup(); throw error }
  void cdp.call('Fetch.enable', {
    patterns: [{ urlPattern: '*://www.doubao.com/chat/completion*', requestStage: 'Response' }],
  }).catch(error => failTurn(error as Error))
  timer = setTimeout(() => failTurn(new Error('官方浏览器回复超时')), timeoutMs)
  if (options.signal !== undefined) {
    abortListener = () => {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      failTurn(error)
    }
    options.signal.addEventListener('abort', abortListener, { once: true })
  }
  void (async () => {
    try {
      // Each DSH turn is self-contained. Starting a new official conversation
      // avoids ever sending a delta without the history it depends on.
      // Reloading the chat page costs most of a relayed turn (~10s of the
      // 14s measured). It is only needed when the page is somewhere else;
      // an already-open chat page can take the prompt as-is.
      const location = await cdp.call('Runtime.evaluate', {
        expression: 'location.href',
        returnByValue: true,
      }).catch(() => undefined)
      const href = String((location?.result as { value?: unknown } | undefined)?.value ?? '')
      if (!href.startsWith(CHAT_URL)) {
        await cdp.call('Page.navigate', { url: CHAT_URL })
      }
      await waitForComposer(cdp, Math.min(timeoutMs, 20_000))
      await cdp.call('Input.insertText', { text: prompt })
      for (const type of ['keyDown', 'keyUp']) {
        await cdp.call('Input.dispatchKeyEvent', {
          type,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          nativeVirtualKeyCode: 13,
          text: type === 'keyDown' ? '\r' : '',
        })
      }
    } catch (error) { failTurn(error as Error) }
  })()
  void offPaused
  void offFailed

  // Wait for the page's own response headers: status and content type decide
  // whether the caller reads at all, and they arrive long before the first
  // token. The body itself is streamed from here on.
  try {
    await headersSeen
  } catch (error) {
    cleanup()
    throw error
  }
  if (closed) throw new Error('官方浏览器回复超时')

  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController
      void pump()
    },
    // The reader wants more: wake the pump parked in `waitForPull`.
    pull() { signalPull() },
    cancel() { cleanup() },
  })
  return { response: new Response(body, { status, statusText, headers }), finished }
}


/** Result of one page-driven upload. */
export interface PageUpload {
  /** Doubao's resource id, the value the attachment block carries. */
  uri: string
}

const UPLOAD_PATH = '/upload/v1/'

/**
 * Upload one image through the official page, and return Doubao's resource uri.
 *
 * WHY THE PAGE AND NOT fetch(): `/alice/resource/prepare_upload` hands back an STS
 * triple, but the web client does NOT sign the object-store request with it. It
 * sends `Authorization: SpaceKey/<service>/1/:version:v2:<jwt>` where the JWT is
 * HS256-signed over a payload whose `accessKey` is the literal string
 * `fake_access_key` and whose `fileInfos[].oidKey` is the file's own object key.
 * That token is minted server-side per file, so it cannot be reproduced offline:
 * every STS-derived signature (TOS4, Volcengine HMAC, bearer) is rejected. Driving
 * the page's own uploader is therefore the only correct implementation, not a
 * workaround.
 *
 * A synthetic ClipboardEvent is ignored by the app (it checks `isTrusted`), while
 * `Input.dispatchDragEvent` with a real path IS a trusted user drop and makes the
 * page run its uploader exactly as if the user had dragged the file in.
 */
async function uploadImageOnce(
  bytes: Uint8Array,
  extension: string,
  options: RelayOptions,
): Promise<PageUpload> {
  throwIfAborted(options.signal)
  const cfg = config()
  const port = options.port ?? cfg.port ?? DEFAULT_PORT
  const timeoutMs = options.timeoutMs ?? cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const target = await ensureChatTarget(port, options.signal)
  if (!target.webSocketDebuggerUrl) throw new Error('官方页面没有 CDP 地址')
  const cdp = await withAbort(Cdp.open(target.webSocketDebuggerUrl), options.signal)
  // Date.now() alone collided for concurrent same-format uploads. A UUID keeps
  // every drop's path distinct even when requests arrive in the same millisecond.
  const file = join(tmpdir(), `dsh-doubao-image-${Date.now()}-${randomUUID()}.${extension}`)
  const call = (method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> =>
    withAbort(cdp.call(method, params), options.signal)
  let off = (): void => {}
  try {
    writeFileSync(file, bytes)
    await call('Network.enable')
    await call('Runtime.enable')

    let uploaded: string | undefined
    off = cdp.on('Network.requestWillBeSent', (params) => {
      const request = params.request as { url?: unknown } | undefined
      const url = typeof request?.url === 'string' ? request.url : ''
      const at = url.indexOf(UPLOAD_PATH)
      if (at === -1) return
      // Everything after the object path is the resource id the chat body wants.
      const uri = url.slice(at + UPLOAD_PATH.length).split('?')[0] ?? ''
      if (uri.includes('/')) uploaded = uri
    })

    // The composer must exist before a drop means anything; a cold profile shows
    // the login shell for a few seconds.
    const deadline = Date.now() + timeoutMs
    let rect: { x: number; y: number } | undefined
    while (Date.now() < deadline && rect === undefined) {
      throwIfAborted(options.signal)
      const probe = await call('Runtime.evaluate', {
        expression: `(() => {
          const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]')
          if (!el) return null
          const r = el.getBoundingClientRect()
          if (!r.width || !r.height) return null
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        })()`,
        returnByValue: true,
      })
      rect = (probe.result as { value?: { x: number; y: number } | null } | undefined)?.value ?? undefined
      if (rect === undefined) await sleep(400, options.signal)
    }
    if (rect === undefined) throw new Error('官方页面没有找到对话输入框')

    const data = { items: [], files: [file], dragOperationsMask: 1 }
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await call('Input.dispatchDragEvent', { type, x: rect.x, y: rect.y, data })
      await sleep(200, options.signal)
    }
    while (Date.now() < deadline && uploaded === undefined) {
      await sleep(200, options.signal)
    }
    if (uploaded === undefined) throw new Error('官方页面没有完成图片上传')
    return { uri: uploaded as string }
  } finally {
    off()
    try { unlinkSync(file) } catch { /* the OS temp dir owns it now */ }
    try { cdp.close() } catch { /* already gone */ }
  }
}

/** Serialize a page operation against both chats and other upload batches. */
function enqueueRelay<T>(operation: () => Promise<T>): Promise<T> {
  const run = relayQueue.then(operation, operation)
  relayQueue = run.then(() => undefined, () => undefined)
  return run
}

/**
 * Upload one whole turn atomically with respect to the shared composer. Another
 * request cannot submit a chat or drop a file between this turn's images.
 */
export function uploadImagesViaPage(
  images: readonly { bytes: Uint8Array; extension: string }[],
  options: RelayOptions = {},
): Promise<PageUpload[]> {
  return enqueueRelay(async () => {
    const uploaded: PageUpload[] = []
    for (const image of images) {
      throwIfAborted(options.signal)
      uploaded.push(await uploadImageOnce(image.bytes, image.extension, options))
    }
    return uploaded
  })
}

/** Backward-compatible single-image entry point, using the same queue. */
export async function uploadImageViaPage(
  bytes: Uint8Array,
  extension: string,
  options: RelayOptions = {},
): Promise<PageUpload> {
  const [upload] = await uploadImagesViaPage([{ bytes, extension }], options)
  if (upload === undefined) throw new Error('官方页面没有完成图片上传')
  return upload
}

/** Serialize turns: one official page must never submit two turns at once. */
export function browserRelayChat(prompt: string, options: RelayOptions = {}): Promise<Response> {
  const run = relayQueue.then(
    () => relayOnce(prompt, options),
    () => relayOnce(prompt, options),
  )
  // The queue advances when the previous BODY is finished, not when its headers
  // arrive: with a streaming response those are now two different moments.
  relayQueue = run.then(turn => turn.finished, () => undefined)
  return run.then(turn => turn.response)
}
