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
 * surfaced as concise step lines in the reasoning stream — see
 * {@link createAcpStepFormatter} — so a long agent run shows its progress
 * instead of going silent for minutes. They are NEVER emitted as OpenAI
 * `tool_calls`: the outer agent cannot choose or parameterise the CLI's tools,
 * and pretending otherwise would deadlock the host.
 *
 * @module dsh-connect-doubao-plus/acp-chat
 */
import { randomUUID } from 'node:crypto'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { AcpClient, AcpError, type AcpErrorCode } from './doubao-acp.ts'
import { MAX_TIMER_DELAY_MS } from './doubao-http-response.ts'
import { cliResumeConversation, gatewayConversationFor } from './doubao-cli-handoff.ts'
import { gatewayStreamChat } from './doubao-gateway.ts'
import type { DoubaoChatResult, DoubaoUpstreamError, StreamCallbacks } from './doubao-upstream.ts'
import type { ChatRequestOptions } from './doubao-upstream.ts'
import type { DoubaoCredentials } from './doubao-auth.ts'

const TOOL_FENCE_RE = /```doubao-tool[\s\S]*?```\s*$/

/**
 * Timeout budget for a single ACP turn. Both are env-tunable; `0` disables the
 * watchdog so an arbitrarily long (multi-hour) session is never cut off.
 * Defaults allow 30 minutes of silence and 12 hours for one turn — long agent
 * runs and slow tool executions routinely exceed the old 10/600s limits.
 */
function turnBudget(envName: string, fallback: number): number {
  const raw = process.env[envName]?.trim()
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  // Above MAX_TIMER_DELAY_MS, Node clamps the setTimeout to 1 ms: an
  // out-of-range value would abort immediately, not wait longer.
  return Number.isFinite(n) && n >= 0 && n <= MAX_TIMER_DELAY_MS ? n : fallback
}
export const ACP_TURN_IDLE_MS = turnBudget('DSH_DOUBAO_ACP_IDLE_MS', 30 * 60 * 1000)
export const ACP_TURN_HARD_MS = turnBudget('DSH_DOUBAO_ACP_HARD_MS', 12 * 60 * 60 * 1000)

/** Map the shim's string reasoning level onto an ACP `effort` config value. */
export function effortFromOptions(level: string | number | undefined | null): string | undefined {
  if (level === undefined || level === null) return undefined
  if (typeof level === 'string') {
    const v = level.trim().toLowerCase()
    if (v === 'low') return 'low'
    // CodeRabbit: the shim maps a user-chosen `medium` to `mid`, and the catalog
    // defines `mid` as level 4 — which effortToAcp renders as `medium`. Map both
    // `mid` and `medium` to `medium` so the user actually gets the middle rung.
    if (v === 'mid' || v === 'medium') return 'medium'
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
 * Build a formatter that turns ACP `session/update` notifications into
 * concise step lines for the reasoning panel (or `null` when the update
 * carries no user-visible step).
 *
 * WHY. Reference: magpie-doubao-work-auth streams every upstream step to the
 * client instead of swallowing them. The Doubao CLI executes tools locally,
 * so its `tool_call` / `tool_call_update` / `plan` updates are the only
 * window into a long agent run. Surfacing them also renews every idle
 * watchdog in the stack (the shim's request lifecycle, the ACP turn timer),
 * which is what used to cut multi-hour sessions off mid-tool-execution.
 *
 * The formatter remembers each call's name across updates (an update often
 * carries only `status`) and emits one line per state change, so a burst of
 * `in_progress` patches does not spam the panel.
 */
export function createAcpStepFormatter(): (update: Record<string, unknown>) => string | null {
  const names = new Map<string, string>()
  const lastState = new Map<string, 'pending' | 'in_progress' | 'completed' | 'failed'>()
  return (update: Record<string, unknown>): string | null => {
    if (update === null || typeof update !== 'object') return null
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : ''
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const callId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
      const title = typeof update.title === 'string' ? update.title.trim() : ''
      const toolKind = typeof update.kind === 'string' ? update.kind.trim() : ''
      if (title !== '') names.set(callId, title)
      else if (toolKind !== '' && !names.has(callId)) names.set(callId, toolKind)
      const name = names.get(callId) ?? ''
      if (name === '') return null
      // ACP updates carry only the fields that changed: an omitted `status`
      // keeps the call's last known state instead of resetting a finished
      // call to in_progress (e.g. a rawOutput patch after `completed`).
      // `pending` is its own state: the call has NOT started executing yet,
      // and the real `in_progress` update that follows must still show.
      //
      // CodeRabbit round 26: ACP v1 lets the FIRST tool_call omit `status`,
      // defaulting it to `pending` — so a first call with no status must still
      // show a waiting step. Only a LATER tool_call_update with no status means
      // "unchanged" and keeps the call's last known state.
      const statusRaw = typeof update.status === 'string' ? update.status : undefined
      const omittedDefault = kind === 'tool_call' ? 'pending' : undefined
      const state = statusRaw === 'failed' ? 'failed'
        : statusRaw === 'completed' ? 'completed'
        : statusRaw === 'pending' ? 'pending'
        : statusRaw === undefined ? (lastState.get(callId) ?? omittedDefault)
        : 'in_progress'
      if (state === undefined) return null
      if (lastState.get(callId) === state) return null
      lastState.set(callId, state)
      const mark = state === 'failed' ? '❌' : state === 'completed' ? '✅' : state === 'pending' ? '⏳' : '🔧'
      const label = state === 'failed' ? '失败' : state === 'completed' ? '完成' : state === 'pending' ? '等待执行' : '执行中'
      return `${mark} 工具${label}：${name}\n`
    }
    if (kind === 'plan') {
      const entries = Array.isArray(update.entries) ? update.entries : []
      if (entries.length === 0) return null
      const lines = entries.slice(0, 8).map((entry) => {
        const row = (entry ?? {}) as Record<string, unknown>
        const content = typeof row.content === 'string' ? row.content : ''
        const done = row.status === 'completed'
        return `- [${done ? 'x' : ' '}] ${content}`
      })
      const more = entries.length > 8 ? `\n- …等共 ${entries.length} 项` : ''
      return `📋 计划更新（${entries.length} 项）：\n${lines.join('\n')}${more}\n`
    }
    return null
  }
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
let sharedRoot: string | undefined

/**
 * Process-wide shared ACP client + session manager.
 *
 * Spawning `doubao acp serve` costs 1-2 s, so one CLI subprocess is reused
 * across turns (the client idle-reclaims it after ACP_IDLE_EXIT_MS). Tests and
 * the doctor override this via {@link setSharedAcp}.
 *
 * CodeRabbit: the client's file sandbox is rooted at `workspaceRoot`, which must
 * match the session working directory or the CLI's legitimate reads/writes to the
 * project are rejected (or the sandbox is wider than the session). When the
 * requested root changes, the shared client is rebuilt so sandbox and session stay
 * aligned; a single client never serves two different roots.
 */
export function sharedAcp(
  logger?: (m: string) => void,
  workspaceRoot?: string,
): { client: AcpClient; session: AcpChatSession } {
  const root = workspaceRoot ?? process.cwd()
  if (sharedClient === null || sharedSession === null || sharedRoot !== root) {
    if (sharedClient !== null) {
      try { sharedClient.stop() } catch { /* already gone */ }
    }
    sharedRoot = root
    sharedClient = new AcpClient({ logger: logger ?? (() => {}), workspaceRoot: root })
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
 * Per-`cwd|model|conversation` session manager: reuses CLI sessions across turns
 * of the SAME conversation, keeps one in-flight turn per key (serialisation), and
 * persists the mapping so a DSH restart resumes the same CLI history.
 *
 * CodeRabbit: the conversation identity is part of the key. Two independent DSH
 * conversations that happen to share a cwd and model must NOT resume each other's
 * CLI history, so `conversationId` distinguishes them; when it is unknown the
 * caller passes a per-turn token, which yields a fresh session rather than a
 * blind model-only reuse.
 */
export class AcpChatSession {
  private readonly locks = new Map<string, SessionLock>()

  constructor(private readonly client: AcpClient, private readonly logger: (m: string) => void = () => {}) {}

  private keyOf(cwd: string, modelKey: string, conversationId: string): string {
    return `${cwd}|${modelKey}|${conversationId}`
  }

  /** Run `fn` while holding the per-key lock; concurrent callers queue. */
  async withLock<T>(cwd: string, modelKey: string, conversationId: string, fn: () => Promise<T>): Promise<T> {
    const key = this.keyOf(cwd, modelKey, conversationId)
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
  async prepare(cwd: string, modelKey: string, conversationId: string, effort: string | undefined): Promise<string> {
    await this.client.ensureStarted()
    const key = this.keyOf(cwd, modelKey, conversationId)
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

  /**
   * Forget a session mapping (explicit conversation reset only).
   *
   * An interrupted turn must NOT drop the mapping: the next turn calls
   * `session/load` to revive the same CLI history on the Doubao side.
   */
  forget(cwd: string, modelKey: string, conversationId: string): void {
    this.client.dropSession(this.keyOf(cwd, modelKey, conversationId))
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
    // CodeRabbit: a CLI login failure is NOT a web-session death. Mapping
    // `acp_login_required` to `session_dead` makes the streaming shim run
    // revokeSession(), which seals away the current account's web credentials —
    // collateral damage for what is purely a "run `doubao login`" condition.
    // Keep it a plain, non-revoking upstream error and let the message (which
    // already says to run `doubao login`) guide the user.
    const kind = error.code === 'acp_cli_missing' || error.code === 'acp_unavailable' ? 'network'
      : error.code === 'acp_timeout' ? 'network'
      : 'upstream'
    // A CLI timeout is NOT a risk-control event (CodeRabbit PR #33): the third
    // ctor arg is `rateLimited`, and `true` here classified the timeout as
    // `rate_limited` (slider hint) AND recorded an account cooldown — the same
    // misuse the transport catch had, in the ACP path. Keep it false; the
    // 504 httpStatus already makes an UNDELIVERED timeout retryable.
    const rateLimited = false
    return new ErrorCtor(error.message, undefined, rateLimited, { kind, httpStatus: error.status })
  }
  return new ErrorCtor((error as Error).message ?? String(error), undefined, false, { kind: 'upstream' })
}

/**
 * Stage inbound images inside the CLI's workspace so its own Read tool can
 * inspect them. ACP `session/prompt` rejects `{type:'image'}` blocks
 * (`Unsupported prompt content: image`) and `resource_link` requires client
 * `fs/read_text_file` support; writing the bytes to a local file and naming
 * the path in the prompt is the one path verified live with the CLI (it read a
 * 1x1 PNG and reported the exact RGBA colour).
 *
 * Returns the cleanup function and the path-hint lines to append to the prompt.
 */
export function stageAcpImages(
  images: readonly { bytes: Uint8Array; format: string }[],
  cwd: string,
): { hint: string; cleanup: () => void } {
  if (images.length === 0) return { hint: '', cleanup: () => {} }
  const dir = join(cwd, '.dsh-doubao-inbound')
  mkdirSync(dir, { recursive: true })
  const paths: string[] = []
  const extOf = (format: string): string => {
    const clean = format.replace(/[^a-zA-Z0-9]/g, '').toLowerCase()
    return clean === '' ? 'png' : clean
  }
  for (const image of images) {
    const file = join(dir, `${randomUUID()}.${extOf(image.format)}`)
    writeFileSync(file, image.bytes)
    paths.push(file)
  }
  const hint = '\n\n[用户附带了以下图片，请先用 Read 工具逐一读取并分析，再回答：'
    + paths.map((p) => `\n- ${p}`).join('') + ']'
  return {
    hint,
    cleanup: () => {
      for (const p of paths) {
        try { rmSync(p, { force: true }) } catch { /* best effort */ }
      }
      try { rmSync(dir, { force: true }) } catch { /* only removes empty dir; concurrent turns keep theirs */ }
    },
  }
}

/**
 * CodeRabbit rounds 24/25: hold the session lock until a cancelled turn FULLY
 * finishes, so a dispatch retry reusing the session cannot pick up the
 * cancelled turn's trailing updates. ACP v1 lets the CLI emit the cancelled
 * turn's FINAL updates after the `session/cancel` notification; the retry
 * reuses the same session and subscribes a fresh listener that filters by
 * sessionId only, so those late updates would otherwise leak into the new
 * round's content/reasoning.
 *
 * The completion signal is the agent's LATE 'cancelled' prompt response
 * (client.waitForLateSettle). The turn's trailing updates precede that
 * response, so while this holds the lock they arrive and are dropped — this
 * round's listener was already removed and no other listener exists for a
 * locked session. A fixed quiet window (round 24) could end BEFORE a slow
 * finalization's update and leak it; waiting for the signal cannot. Bounded by
 * a hard cap for a misbehaving agent that never replies.
 */
const ACP_CANCEL_DRAIN_MAX_MS = 1_000
/**
 * Resolves `true` when the cancelled turn's completion signal arrived (safe to
 * reuse the session), `false` when the wait timed out (the old turn's end is
 * UNCONFIRMED — CodeRabbit round 26 — so a retry must not reuse this session).
 */
async function drainSessionUpdates(client: AcpClient, sid: string): Promise<boolean> {
  return client.waitForLateSettle(sid, ACP_CANCEL_DRAIN_MAX_MS)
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
    /**
     * Stable identity of the DSH conversation this turn belongs to. Included in
     * the session key so two independent conversations sharing a cwd+model do not
     * resume each other's CLI history. When omitted, a per-turn token is used and
     * the turn gets a fresh session (no cross-conversation reuse).
     */
    conversationId?: string
    /** Shared session manager (one per plugin instance). */
    session?: AcpChatSession
    /** Client to use (defaults to a fresh one). */
    client?: AcpClient
  } = {},
  ErrorCtor?: AcpErrorCtor,
): Promise<DoubaoChatResult> {
  if (ErrorCtor === undefined) throw new Error('acp: missing upstream error constructor')
  if (prompt.trim() === '') {
    throw new ErrorCtor('ACP 模式需要至少一条非空用户消息', 710020202, false, { kind: 'upstream' })
  }
  // Read abort state through a helper: a direct `options.signal?.aborted === true`
  // check would narrow the type for the rest of the function, but the signal can
  // become aborted asynchronously between checks.
  const isAborted = (): boolean => options.signal?.aborted === true
  // CodeRabbit: reject an already-cancelled request before doing any work.
  if (isAborted()) {
    throw new ErrorCtor('请求已取消', undefined, false, { kind: 'upstream', local: true })
  }

  // A gateway-opened 1M conversation is bound to a numeric server-side
  // conversation id. ACP session/load only accepts local UUIDs, so continue
  // such conversations via `doubao --resume <id> -p` WITHOUT declaring --model.
  const handoff = gatewayConversationFor(options.conversationId)
  // ACP CLI has no project-binding option (`session/new` exposes only
  // `_permissions` / `model` / `effort`). The companion gateway creates every
  // new HTTP conversation inside the `dsh-connect-doubao-plus` project and
  // echoes its numeric `doubao_conversation_id`, which the CLI can resume.
  // Bootstrap the FIRST turn of a tracked DSH conversation through the gateway
  // so the Doubao-side thread is born inside the project; later turns take the
  // `--resume` handoff above. If the gateway is unavailable, fall back to ACP.
  if (handoff === undefined && options.conversationId !== undefined && options.project !== undefined) {
    try {
      const bootstrap = await gatewayStreamChat(prompt, options, ErrorCtor)
      if (bootstrap.text !== '' || bootstrap.images.length > 0) {
        return bootstrap
      }
    } catch {
      /* gateway unavailable: continue on the native ACP path */
    }
  }
  if (handoff !== undefined) {
    const handoffId = handoff.conversationId
    options.callbacks?.onAccepted?.()
    options.callbacks?.onTurnIds?.({ conversationId: handoffId, questionId: `handoff-${randomUUID()}` })
    const resumed = cliResumeConversation(handoffId, prompt, handoff.model === undefined ? {} : { model: handoff.model })
    if (!resumed.ok) {
      throw new ErrorCtor(`CLI 接管网关会话失败：${resumed.error ?? '未知错误'}`, undefined, false, { kind: 'upstream' })
    }
    options.callbacks?.onText?.(resumed.text, 'chunk')
    return { text: resumed.text, conversationId: handoffId, thinking: false, images: [] }
  }

  const cwd = options.workDir ?? (process.env.DSH_DOUBAO_ACP_WORKDIR?.trim() || process.cwd())
  const modelKey = options.modelKey ?? '9'
  const effort = effortFromOptions(options.reasoningLevel)
  // A stable conversation id keeps a conversation's turns on one CLI session;
  // without one, fall back to a per-turn token so the session is never reused
  // across independent conversations (CodeRabbit: no blind model-only reuse).
  const conversationId = options.conversationId ?? `ephemeral-${randomUUID()}`

  const shared = sharedAcp(
    options.callbacks === undefined ? undefined : (m) => options.callbacks?.onEvent?.(m),
    cwd,
  )
  const client = options.client ?? shared.client
  const manager = options.session ?? shared.session

  let content = ''
  // Actual agent_thought_chunk content ONLY. The truncation and empty-reply
  // checks below must not be satisfied by tool/plan step lines alone: a turn
  // that only reported steps and ended on `max_tokens` (or with no answer)
  // is still a truncated/empty answer, not a successful one (CodeRabbit
  // full-review round 6).
  let reasoning = ''
  // Ordered thoughts + step lines: what the client saw as reasoning deltas
  // and what the returned result reports (CodeRabbit full-review round 4).
  let reasoningAll = ''
  /**
   * Set when a callback REPORTED the delta was written to the end client
   * (CodeRabbit rounds 14/15): a non-empty local buffer means nothing — the
   * shim's chat path provides no onText/onThinking, and an activity-only
   * listener (image requests) reports nothing. The timeout catch below counts
   * THIS, not the buffers and not callback existence.
   */
  let clientSawOutput = false
  /**
   * Set when the CLI reported a tool call/update (CodeRabbit round 17). Tools
   * may already have had side effects even though no answer was delivered, so
   * a timeout after this must NOT resend the turn (which would re-run them).
   */
  let sawToolActivity = false
  /**
   * CodeRabbit round 26: whether the cancelled turn's completion signal arrived
   * during the drain. `true` (the default, and the value when the turn completed
   * cleanly) means the session is safe to reuse; `false` means the wait timed
   * out and the old turn's end is UNCONFIRMED — a retry reusing this session
   * could pick up its trailing updates, so the timeout is made non-retryable.
   */
  let drainConfirmed = true
  let accepted = false
  const cancelFlag = { cancelled: false }
  // Tool/plan steps become reasoning-panel lines: visible progress during a
  // long run, and every line renews the shim's lifecycle idle timer.
  const formatStep = createAcpStepFormatter()

  const accept = (turnSid: string): void => {
    if (accepted) return
    accepted = true
    if (options.callbacks?.onAccepted?.() === true) clientSawOutput = true
    if (options.callbacks?.onTurnIds?.({ conversationId: turnSid, questionId: `acp-${randomUUID()}` }) === true) {
      clientSawOutput = true
    }
  }

  // CodeRabbit: the lock must cover the WHOLE turn — prepare, subscribe, prompt,
  // cancel and cleanup — so a second turn on the same key cannot interleave
  // prompts/updates on the same session while the first is still running.
  let result: DoubaoChatResult
  try {
    result = await manager.withLock(cwd, modelKey, conversationId, async (): Promise<DoubaoChatResult> => {
      if (isAborted()) {
        throw new ErrorCtor('请求已取消', undefined, false, { kind: 'upstream', local: true })
      }
      const sid = await manager.prepare(cwd, modelKey, conversationId, effort)

      let offUpdate: () => void = () => {}
      let offActivity: () => void = () => {}
      let offSideEffect: () => void = () => {}
      let idleTimer: NodeJS.Timeout | null = null
      let lastActivity = Date.now()
      const armIdle = (): void => { lastActivity = Date.now() }
      const abort = (): void => {
        cancelFlag.cancelled = true
        try { client.cancel(sid) } catch { /* best effort */ }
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
            accept(sid)
            content += piece
            if (options.callbacks?.onText?.(piece, 'chunk') === true) clientSawOutput = true
          }
        } else if (kind === 'agent_thought_chunk') {
          const piece = String(content0.text ?? '')
          if (piece !== '') {
            accept(sid)
            reasoning += piece
            reasoningAll += piece
            if (options.callbacks?.onThinking?.(piece) === true) clientSawOutput = true
          }
        } else {
          // Tool calls / plans: surface as step lines (the CLI executes them
          // locally, so they are never OpenAI tool_calls).
          const step = formatStep(update)
          if (step !== null) {
            accept(sid)
            // Steps accumulate into the ORDERED buffer (returned result and
            // usage accounting match the live stream — CodeRabbit round 4),
            // but NOT into `reasoning`: steps alone must never satisfy the
            // non-empty-reply checks below (CodeRabbit round 6).
            // Steps are their own lines: pad a newline when the preceding
            // text does not already end with one, and send the SAME padded
            // string to the callback and the buffer so live output matches
            // the returned result (CodeRabbit full-review round 10).
            const padded = reasoningAll === '' || reasoningAll.endsWith('\n')
              ? step
              : `\n${step}`
            reasoningAll += padded
            if (options.callbacks?.onThinking?.(padded) === true) clientSawOutput = true
          }
          if (typeof kind === 'string' && kind.includes('tool')) {
            sawToolActivity = true
            options.callbacks?.onEvent?.(`[acp] ${kind}`)
          }
        }
      })
      offActivity = client.onActivity((activitySession) => {
        // Only arm idle for our own session (or protocol-level activity).
        if (activitySession === null || activitySession === sid) armIdle()
      })
      // CodeRabbit round 29: client-executed side effects (fs/write_text_file)
      // carry no sessionUpdate tool event. Any write at the agent's request
      // during THIS turn is a real side effect — record it like tool activity
      // so a cancelled-confirmed timeout cannot stay retryable and a resend
      // re-run the write. An unattributed write (null sessionId) is counted
      // too: over-marking only blocks a retry, while missing one could repeat
      // it. The listener stays registered until the drain completes (see the
      // finally) so a write landing at the timeout boundary is still recorded.
      offSideEffect = client.onSideEffect((effectSession) => {
        if (effectSession === null || effectSession === sid) sawToolActivity = true
      })

      idleTimer = setInterval(() => {
        if (ACP_TURN_IDLE_MS > 0 && Date.now() - lastActivity > ACP_TURN_IDLE_MS) {
          cancelFlag.cancelled = true
          try { client.cancel(sid) } catch { /* best effort */ }
        }
      }, 5_000)
      idleTimer.unref?.()

      if (options.signal !== undefined) {
        options.signal.addEventListener('abort', abort, { once: true })
      }

      // CodeRabbit round 31: the cancellation re-check and the image staging
      // run AFTER the listeners above are registered but BEFORE the prompt
      // try/finally is entered — a cancel or a staging failure on those lines
      // used to leak every subscription on the SHARED client (later writes
      // walked this dead turn's closures). The same cleanup as the prompt
      // finally runs on these early exits too.
      let staged: ReturnType<typeof stageAcpImages>
      try {
        if (isAborted() || cancelFlag.cancelled) {
          throw new ErrorCtor('请求已取消', undefined, false, { kind: 'upstream', local: true })
        }
        staged = stageAcpImages(options.inboundImages ?? [], cwd)
      } catch (error) {
        offUpdate()
        offActivity()
        offSideEffect()
        if (idleTimer !== null) { clearInterval(idleTimer); idleTimer = null }
        if (options.signal !== undefined) {
          try { options.signal.removeEventListener('abort', abort) } catch { /* ignore */ }
        }
        throw error
      }
      const turnPrompt = prompt + staged.hint
      let completed = false
      try {
        const promptResult = await client.prompt(sid, turnPrompt, ACP_TURN_HARD_MS)
        const stopReason = promptResult.stopReason
        // ACP v1 returns a normal prompt response with stopReason 'cancelled'
        // when the turn was cancelled — not an RPC error. Treat it as an
        // interruption, not a success, but KEEP the session mapping so the next
        // turn resumes the same Doubao conversation via `session/load`.
        if (stopReason === 'cancelled' || cancelFlag.cancelled) {
          throw new ErrorCtor('本轮生成已取消', undefined, false, { kind: 'upstream', local: true })
        }
        completed = true
        if (stopReason === 'max_tokens' && content === '' && reasoning === '') {
          throw new ErrorCtor('豆包 CLI 本轮因长度上限截断，没有产生内容', 710020202, false, { kind: 'upstream' })
        }
        if (content === '' && reasoning === '') {
          throw new ErrorCtor('doubao ACP 返回了空回复', undefined, false, { kind: 'upstream' })
        }
        return {
          text: content,
          conversationId: sid,
          ...(reasoningAll === '' ? {} : { reasoningText: reasoningAll }),
          thinking: reasoning !== '',
          images: [],
        }
      } finally {
        // CodeRabbit round 25: remove THIS round's output listeners FIRST, so
        // trailing updates arriving during the cancel/drain below cannot
        // re-enter the output callbacks or flip the failed round's delivery
        // state — a late chunk would set clientSawOutput and turn the timeout
        // into a non-retryable truncated error, blocking the recovery the drain
        // is meant to enable. The session lock is still held (withLock wraps
        // the whole finally), so the drain still serialises against a retry.
        offUpdate()
        offActivity()
        // On any exit that is not a clean completion, cancel the CLI's running
        // turn (the RPC timeout alone only rejects our Promise; the CLI would
        // keep generating / running tools). Keep the session mapping so the
        // Doubao-side conversation survives interruption and can be resumed.
        if (!completed) {
          // CodeRabbit round 28: keep a SIDE-EFFECT-ONLY listener through the
          // cancel + drain. The main output listener was removed above (late
          // text must not re-enter the output callbacks or flip the failed
          // round's delivery state), but a tool executing right at the timeout
          // boundary still emits its tool_call/tool_call_update AFTER that —
          // and forgetting it would let the dispatch retry re-run the tool.
          // This listener only records `sawToolActivity` and discards
          // everything else, so it neither delivers text nor flips
          // clientSawOutput.
          const offSideEffects = client.onUpdate((params) => {
            if (params.sessionId !== undefined && params.sessionId !== sid) return
            const update = (params.update as Record<string, unknown>) ?? {}
            const kind = update.sessionUpdate
            if (typeof kind === 'string' && kind.includes('tool')) sawToolActivity = true
          })
          try { client.cancel(sid) } catch { /* best effort */ }
          // CodeRabbit round 24: ACP v1 lets the CLI emit the cancelled turn's
          // final updates after the cancel notification. Drain them HERE, under
          // the lock, so a dispatch retry reusing this session (whose listener
          // filters by sessionId only) cannot pick them up into the new round.
          // CodeRabbit round 26: record whether the cancellation was CONFIRMED
          // (the agent's late 'cancelled' response arrived). An unconfirmed turn
          // makes the timeout non-retryable below, so a retry never reuses a
          // session whose old turn may still emit trailing updates.
          try {
            drainConfirmed = await drainSessionUpdates(client, sid)
          } finally {
            offSideEffects()
          }
        }
        staged.cleanup()
        // CodeRabbit round 30: the fs-write side-effect listener must be
        // removed on EVERY exit, not only failed ones — a successful turn
        // otherwise leaks it on the SHARED client, and successive turns
        // accumulate closures while every later write walks all of them. On
        // the failure path the removal above has already happened after the
        // drain (so a write landing at the timeout boundary is still recorded);
        // here it is a no-op, and on success it is the only removal.
        offSideEffect()
        if (idleTimer !== null) { clearInterval(idleTimer); idleTimer = null }
        if (options.signal !== undefined) {
          try { options.signal.removeEventListener('abort', abort) } catch { /* ignore */ }
        }
      }
    })
  } catch (error) {
    // CodeRabbit PR #33 + round 16: once content or reasoning has been delivered
    // to the client, a mid-turn failure (timeout or any other error) is a
    // TRUNCATED answer. toUpstreamError would
    // keep httpStatus 504, and isRetryableFailure checks httpStatus >= 500
    // BEFORE transport — so the shim would auto-retry a half-seen turn (a
    // retry opens a new thread and duplicates the visible output). Drop the
    // httpStatus and mark truncated. Nothing delivered → keep the 504
    // retryable recovery.
    //
    // CodeRabbit round 14: `clientSawOutput`, NOT the local buffers — a
    // non-stream caller has no onText/onThinking, so its buffers never became
    // client-visible and its timeout stays retryable.
    //
    // CodeRabbit round 16: once the client has seen output, ANY later failure
    // is a truncated answer, not only a timeout. A delivered turn must never
    // enter the dispatch retry (which would resend and repeat visible output);
    // drop HTTP status/transport flags and keep `truncated`.
    if (clientSawOutput) {
      const message = error instanceof Error ? error.message : String(error)
      throw new ErrorCtor(message, undefined, false, { kind: 'upstream', truncated: true })
    }
    // CodeRabbit round 17: tool activity precedes any answer delivery in a
    // non-stream caller. A 504/transport failure after a tool ran must not be
    // retried — resending the turn would execute the same tool again. Keep
    // the failure's classification but drop retryability (no httpStatus /
    // transport; mark truncated).
    if (sawToolActivity) {
      const mapped = toUpstreamError(error, ErrorCtor)
      if (mapped.transport || (mapped.httpStatus ?? 0) >= 500) {
        throw new ErrorCtor(mapped.message, mapped.code, false, {
          ...(mapped.kindHint === undefined ? {} : { kind: mapped.kindHint }),
          truncated: true,
        })
      }
      throw mapped
    }
    // CodeRabbit round 26: the cancellation could NOT be confirmed (the drain
    // timed out waiting for the agent's 'cancelled' response), so the old turn's
    // end is unconfirmed. A dispatch retry reusing this session could pick up the
    // old turn's trailing updates (its listener filters by sessionId only). Make
    // an unconfirmed-turn timeout non-retryable rather than resend into a
    // possibly-contaminated session; a confirmed timeout keeps its 504 recovery.
    if (!drainConfirmed && error instanceof AcpError && error.code === 'acp_timeout') {
      const mapped = toUpstreamError(error, ErrorCtor)
      throw new ErrorCtor(mapped.message, mapped.code, false, {
        ...(mapped.kindHint === undefined ? {} : { kind: mapped.kindHint }),
        truncated: true,
      })
    }
    throw toUpstreamError(error, ErrorCtor)
  }
  return result
}
