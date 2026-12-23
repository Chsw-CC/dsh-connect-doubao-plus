/**
 * OpenAI-shaped chat turns over the native ACP client.
 *
 * Ported from the companion Python gateway's `doubao_gw/acp_chat.py`
 * (see `gateway/` in this repo). Translates a flattened Doubao prompt plus
 * stream callbacks into an ACP `session/prompt` turn, and the CLI's
 * `session/update` notifications back into the shim's `StreamCallbacks`
 * contract — the same surface `gatewayStreamChat` satisfies, so the shim can
 * route a turn to ACP or the HTTP gateway interchangeably.
 *
 * Two hardening behaviours carried over from the gateway's CodeRabbit review:
 *   - per-`cwd|model` serialisation lock, so concurrent turns on the same
 *     session never interleave the CLI's output;
 *   - cancel-on-abnormal-exit, so a half-finished turn is never reused as a
 *     completed session.
 *
 * ACP tool events (the CLI reads/writes files and runs commands locally) are
 * logged but never surfaced as OpenAI `tool_calls` — the outer agent cannot
 * choose or parameterise those tools, and pretending otherwise would deadlock
 * the host. Only `agent_message_chunk` / `agent_thought_chunk` become deltas.
 *
 * @module dsh-connect-doubao-plus/acp-chat
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { AcpClient, AcpError, type AcpErrorCode } from './doubao-acp.ts'
import type { DoubaoChatResult, DoubaoUpstreamError, StreamCallbacks } from './doubao-upstream.ts'
import type { ChatRequestOptions } from './doubao-upstream.ts'
import type { DoubaoCredentials } from './doubao-auth.ts'

const TOOL_FENCE_RE = /```doubao-tool[\s\S]*?```\s*$/

/** Idle window before an in-flight ACP turn is cancelled (ms). */
export const ACP_TURN_IDLE_MS = 180_000
/** Hard ceiling for a single ACP turn (ms). */
export const ACP_TURN_HARD_MS = 10 * 60 * 1000

/** Map the shim's string reasoning level onto an ACP `effort` config value. */
export function effortFromOptions(level: string | number | undefined | null): string | undefined {
  if (level === undefined || level === null) return undefined
  if (typeof level === 'string') {
    const v = level.trim().toLowerCase()
    if (v === 'low' || v === 'mid' || v === 'medium') return 'low'
    if (v === 'high') return 'high'
    if (v === 'xhigh') return 'xhigh'
    if (v === 'max') return 'max'
    if (v === 'auto') return 'auto'
    return undefined
  }
  return effortToAcp(level)
}

/** Map a Doubao reasoning level (3..8) onto an ACP `effort` config value. */
export function effortToAcp(level: number | undefined | null): string | undefined {
  if (level === undefined || level === null) return undefined
  const n = Number(level)
  if (!Number.isFinite(n)) return undefined
  if (n <= 3) return 'low'
  if (n === 4) return 'medium'
  if (n === 5) return 'high'
  if (n === 6) return 'xhigh'
  if (n === 7) return 'max'
  return 'auto'
}

/**
 * Build the full conversation prompt for an ACP turn.
 *
 * ACP's `session/load` restores CLI-side history, but a *new* session has no
 * context, so sending only the last user message would drop the system prompt
 * and prior turns. Render the whole transcript with role labels; a single user
 * message is passed through verbatim.
 */
export function buildFullPrompt(
  messages: ReadonlyArray<{ role?: string; content?: unknown }>,
  headerText?: string,
): string {
  if (headerText !== undefined && headerText.trim() !== '') {
    return headerText.replace(TOOL_FENCE_RE, '').trim()
  }
  if (!Array.isArray(messages) || messages.length === 0) return ''
  if (messages.length === 1 && messages[0]?.role === 'user') {
    const content = messages[0]?.content
    if (typeof content === 'string') return content.replace(TOOL_FENCE_RE, '').trim()
  }
  const parts: string[] = []
  for (const msg of messages) {
    const role = msg.role ?? 'user'
    const content = msg.content
    let text: string
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      const fragments: string[] = []
      for (const p of content) {
        if (typeof p === 'string') fragments.push(p)
        else if (p !== null && typeof p === 'object' && (p.type === 'text' || p.type === 'input_text')) {
          fragments.push(String((p as { text?: unknown }).text ?? ''))
        }
      }
      text = fragments.join('\n')
    } else text = content === undefined || content === null ? '' : String(content)
    text = text.replace(TOOL_FENCE_RE, '').trim()
    if (text === '') continue
    if (role === 'system' || role === 'developer') parts.push(`[system]\n${text}`)
    else if (role === 'assistant') parts.push(`[assistant]\n${text}`)
    else if (role === 'tool') parts.push(`[tool result]\n${text}`)
    else parts.push(text)
  }
  return parts.join('\n\n')
}

/** Extract only the last user message (legacy helper kept for parity). */
export function lastUserText(messages: ReadonlyArray<{ role?: string; content?: unknown }>, headerText?: string): string {
  if (headerText !== undefined && headerText.trim() !== '') return headerText.replace(TOOL_FENCE_RE, '').trim()
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]
    if (msg === undefined || msg.role !== 'user') continue
    const content = msg.content
    if (typeof content === 'string') return content.replace(TOOL_FENCE_RE, '').trim()
    if (Array.isArray(content)) {
      const parts: string[] = []
      for (const p of content) {
        if (typeof p === 'string') parts.push(p)
        else if (p !== null && typeof p === 'object' && (p.type === 'text' || p.type === 'input_text')) {
          parts.push(String((p as { text?: unknown }).text ?? ''))
        }
      }
      return parts.join('\n').replace(TOOL_FENCE_RE, '').trim()
    }
    return content === undefined || content === null ? '' : String(content).replace(TOOL_FENCE_RE, '').trim()
  }
  return ''
}

/** Resolve a working directory for ACP sessions, falling back to cwd. */
export function workDirOf(candidates: ReadonlyArray<string | undefined>, fallback: string): string {
  for (const candidate of candidates) {
    if (candidate === undefined || candidate.trim() === '') continue
    const dir = candidate.trim()
    if (isAbsolute(dir)) return dir
  }
  return fallback
}

/**
 * Process-wide shared ACP client + session manager.
 *
 * Spawning `doubao acp serve` costs 1-2 s, so one CLI subprocess is reused
 * across turns (the client idle-reclaims it after ACP_IDLE_EXIT_MS). Tests and
 * the doctor override this via {@link setSharedAcp}.
 */
let sharedClient: AcpClient | null = null
let sharedSession: AcpChatSession | null = null

export function sharedAcp(logger?: (m: string) => void): { client: AcpClient; session: AcpChatSession } {
  if (sharedClient === null || sharedSession === null) {
    sharedClient = new AcpClient({ logger: logger ?? (() => {}) })
    sharedSession = new AcpChatSession(sharedClient, logger)
  }
  return { client: sharedClient, session: sharedSession }
}

/** Override the shared instances (tests / DI). Pass undefined to reset. */
export function setSharedAcp(client?: AcpClient, session?: AcpChatSession): void {
  sharedClient = client ?? null
  sharedSession = session ?? null
}

interface SessionLock {
  tail: Promise<unknown>
}

/**
 * Per-`cwd|model` session manager: reuses CLI sessions across turns, keeps one
 * in-flight turn per key (serialisation), and persists the mapping so a DSH
 * restart resumes the same CLI history.
 */
export class AcpChatSession {
  private readonly locks = new Map<string, SessionLock>()

  constructor(private readonly client: AcpClient, private readonly logger: (m: string) => void = () => {}) {}

  private keyOf(cwd: string, modelKey: string): string {
    return `${cwd}|${modelKey}`
  }

  /** Run `fn` while holding the per-key lock; concurrent callers queue. */
  async withLock<T>(cwd: string, modelKey: string, fn: () => Promise<T>): Promise<T> {
    const key = this.keyOf(cwd, modelKey)
    const prev = this.locks.get(key) ?? { tail: Promise.resolve() }
    let release: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = prev.tail.then(() => gate)
    this.locks.set(key, { tail })
    await prev.tail.catch(() => {})
    try {
      return await fn()
    } finally {
      release!()
      // Drop the lock entry once it is the tail, to keep the map bounded.
      if (this.locks.get(key)?.tail === tail) this.locks.delete(key)
    }
  }

  /** Prepare (or revive) the CLI session for this turn. */
  async prepare(cwd: string, modelKey: string, effort: string | undefined): Promise<string> {
    await this.client.ensureStarted()
    const key = this.keyOf(cwd, modelKey)
    const existing = this.client.getSession(key)
    if (existing !== undefined && existing !== '') {
      try {
        const result = await this.client.loadSession(existing, cwd)
        const sid = (result.sessionId as string) ?? existing
        await this.applyOptions(sid, modelKey, effort)
        return sid
      } catch (error) {
        this.logger(`[acp] session/load failed (${(error as Error).message}); creating a fresh session`)
      }
    }
    const created = await this.client.newSession(cwd)
    const sid = created.sessionId
    if (typeof sid !== 'string' || sid === '') {
      throw new AcpError('豆包 CLI 没有返回 sessionId', 'acp_no_session' as AcpErrorCode, 502)
    }
    this.client.setSession(key, sid)
    await this.applyOptions(sid, modelKey, effort)
    return sid
  }

  private async applyOptions(sid: string, modelKey: string, effort: string | undefined): Promise<void> {
    // CodeRabbit: a rejected model must surface, not silently fall back to the
    // CLI's current model (which would answer with the wrong one).
    try {
      await this.client.setConfigOption(sid, 'model', modelKey)
    } catch (error) {
      throw new AcpError(
        `豆包 CLI 拒绝了模型 ${modelKey}: ${(error as Error).message}`,
        'acp_invalid_params',
        400,
      )
    }
    const effortName = effort
    if (effortName !== undefined) {
      try {
        await this.client.setConfigOption(sid, 'effort', effortName)
      } catch (error) {
        this.logger(`[acp] effort set_config_option(${effortName}) failed (non-fatal): ${(error as Error).message}`)
      }
    }
  }

  /** Forget a session mapping (used when a turn is cancelled mid-flight). */
  forget(cwd: string, modelKey: string): void {
    this.client.dropSession(this.keyOf(cwd, modelKey))
  }
}

export type AcpErrorCtor = new (
  message: string,
  code?: number,
  rateLimited?: boolean,
  meta?: {
    httpStatus?: number
    transport?: boolean
    truncated?: boolean
    kind?: import('./doubao-upstream.ts').DoubaoErrorKind
    local?: boolean
    retryAfterMs?: number
  },
) => DoubaoUpstreamError

function toUpstreamError(error: unknown, ErrorCtor: AcpErrorCtor): DoubaoUpstreamError {
  if (error instanceof AcpError) {
    const kind = error.code === 'acp_login_required' ? 'session_dead'
      : error.code === 'acp_cli_missing' || error.code === 'acp_unavailable' ? 'network'
      : error.code === 'acp_timeout' ? 'network'
      : error.code === 'acp_invalid_params' ? 'upstream'
      : 'upstream'
    const rateLimited = error.code === 'acp_timeout'
    return new ErrorCtor(error.message, undefined, rateLimited, { kind, httpStatus: error.status })
  }
  return new ErrorCtor((error as Error).message ?? String(error), undefined, false, { kind: 'upstream' })
}

/**
 * One ACP chat turn, translated into the DoubaoChatResult / StreamCallbacks
 * contract the shim consumes. Mirrors `gatewayStreamChat`'s signature so the
 * shim can pick a transport per turn.
 */
export async function acpStreamChat(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    credentials?: DoubaoCredentials
    /** Working directory for the CLI session (tools run here). */
    workDir?: string
    /** Shared session manager (one per plugin instance). */
    session?: AcpChatSession
    /** Client to use (defaults to a fresh one). */
    client?: AcpClient
  } = {},
  ErrorCtor?: AcpErrorCtor,
): Promise<DoubaoChatResult> {
  if (ErrorCtor === undefined) throw new Error('acp: missing upstream error constructor')
  const shared = sharedAcp(options.callbacks === undefined ? undefined : (m) => options.callbacks?.onEvent?.(m))
  const client = options.client ?? shared.client
  const manager = options.session ?? shared.session
  const cwd = options.workDir ?? (process.env.DSH_DOUBAO_ACP_WORKDIR?.trim() || process.cwd())
  const modelKey = options.modelKey ?? '9'
  const effort = effortFromOptions(options.reasoningLevel)

  if (prompt.trim() === '') {
    throw new ErrorCtor('ACP 模式需要至少一条非空用户消息', 710020202, false, { kind: 'upstream' })
  }

  let sid: string
  try {
    sid = await manager.withLock(cwd, modelKey, () => manager.prepare(cwd, modelKey, effort))
  } catch (error) {
    throw toUpstreamError(error, ErrorCtor)
  }

  let content = ''
  let reasoning = ''
  let accepted = false
  const accept = (): void => {
    if (accepted) return
    accepted = true
    options.callbacks?.onAccepted?.()
    options.callbacks?.onTurnIds?.({ conversationId: sid, questionId: `acp-${randomUUID()}` })
  }

  // Subscribe before prompting so no early chunk is missed.
  let offUpdate: () => void = () => {}
  let offActivity: () => void = () => {}
  let idleTimer: NodeJS.Timeout | null = null
  let lastActivity = Date.now()
  const armIdle = (): void => { lastActivity = Date.now() }
  const startIdleWatch = (): void => {
    idleTimer = setInterval(() => {
      if (Date.now() - lastActivity > ACP_TURN_IDLE_MS) {
        try { client.cancel(sid) } catch { /* best effort */ }
      }
    }, 5_000)
    idleTimer.unref?.()
  }

  offUpdate = client.onUpdate((params) => {
    const paramsSession = params.sessionId
    if (typeof paramsSession === 'string' && paramsSession !== sid) return
    armIdle()
    const update = (params.update as Record<string, unknown>) ?? {}
    const kind = update.sessionUpdate
    const content0 = (update.content as Record<string, unknown>) ?? {}
    if (kind === 'agent_message_chunk') {
      const piece = String(content0.text ?? '')
      if (piece !== '') {
        accept()
        content += piece
        options.callbacks?.onText?.(piece, 'chunk')
      }
    } else if (kind === 'agent_thought_chunk') {
      const piece = String(content0.text ?? '')
      if (piece !== '') {
        accept()
        reasoning += piece
        options.callbacks?.onThinking?.(piece)
      }
    } else if (typeof kind === 'string' && kind.includes('tool')) {
      // Tool events are informational only — the CLI executes them locally.
      options.callbacks?.onEvent?.(`[acp] ${kind}`)
    }
  })
  offActivity = client.onActivity((activitySession) => {
    // Only arm idle for our own session (or protocol-level activity).
    if (activitySession === null || activitySession === sid) armIdle()
  })

  const abort = (): void => {
    try { client.cancel(sid) } catch { /* best effort */ }
  }
  if (options.signal !== undefined) {
    if (options.signal.aborted) abort()
    else options.signal.addEventListener('abort', abort, { once: true })
  }

  startIdleWatch()
  let completed = false
  try {
    const result = await client.prompt(sid, prompt, ACP_TURN_HARD_MS)
    completed = true
    const stopReason = result.stopReason
    if (stopReason === 'max_tokens' && content === '' && reasoning === '') {
      // Truncated to nothing: report it rather than an empty success.
      throw new ErrorCtor('豆包 CLI 本轮因长度上限截断，没有产生内容', 710020202, false, { kind: 'upstream' })
    }
    if (content === '' && reasoning === '') {
      throw new ErrorCtor('doubao ACP 返回了空回复', undefined, false, { kind: 'upstream' })
    }
    return {
      text: content,
      conversationId: sid,
      ...(reasoning === '' ? {} : { reasoningText: reasoning }),
      thinking: reasoning !== '',
      images: [],
    }
  } catch (error) {
    // CodeRabbit: a turn that did not complete must not be reused — drop the
    // mapping so the next turn opens a fresh CLI session.
    if (!completed) manager.forget(cwd, modelKey)
    throw toUpstreamError(error, ErrorCtor)
  } finally {
    offUpdate()
    offActivity()
    if (idleTimer !== null) clearInterval(idleTimer)
    if (options.signal !== undefined) {
      try { options.signal.removeEventListener('abort', abort) } catch { /* ignore */ }
    }
  }
}
