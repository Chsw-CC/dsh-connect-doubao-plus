/**
 * doubao-gw upstream adapter for dsh-connect-doubao-plus.
 *
 * Replaces the plugin's direct reverse-proxy egress (raw Doubao HTTP, desktop
 * bridge, browser relay) with the local `doubao-gw` gateway
 * (`../doubao-gateway`, default http://127.0.0.1:18791):
 *
 *   DSH ── shim (OpenAI) ── doubao-gateway.ts ── doubao-gw /v1/chat/completions
 *                                                   │
 *                                                   ├─ identity (.env / CDP) + account pool
 *                                                   ├─ DoubaoModelPreset (work/chat, mode, effort)
 *                                                   ├─ /chat/completion  → fallback /samantha/chat/completion
 *                                                   └─ curl_cffi TLS/HTTP2 fingerprint
 *
 * Gateway URL / key resolution:
 *   1. DOUBAO_GW_URL / DOUBAO_GW_API_KEY environment variables
 *   2. ~/.dsh/doubao-gw.json  { "url": "http://127.0.0.1:18791", "apiKey": "sk-doubao-…" }
 *   3. DOUBAO_GW_KEY_FILE     (file containing only the API key)
 *
 * Rollback: set DSH_DOUBAO_UPSTREAM=direct (or DSH_DOUBAO_GATEWAY=0) to use
 * the original direct egress inside doubao-upstream.ts again.
 *
 * @module dsh-connect-doubao-plus/gateway
 */
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { homeDir } from './doubao-profile.ts'
import { DOUBAO_DEFAULT_MODEL_ID, DOUBAO_IMAGE_MODEL_ID, SKILL_CARRIER_MODEL_ID } from './doubao-catalog.ts'
import { readFrames, StreamParseOverflowError, StreamSilenceError } from './doubao-stream.ts'
import { MAX_TIMER_DELAY_MS } from './doubao-http-response.ts'
import type { DoubaoCredentials } from './doubao-auth.ts'
import type {
  ChatRequestOptions,
  DoubaoChatResult,
  DoubaoErrorKind,
  DoubaoImage,
  DoubaoUpstreamError,
  StreamCallbacks,
} from './doubao-upstream.ts'

export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:18791'
export const GATEWAY_CONFIG_PATH = (): string => process.env.DOUBAO_GW_CONFIG ?? join(homeDir(), '.dsh', 'doubao-gw.json')

import { rememberGatewayConversation } from './doubao-cli-handoff.ts'

/** Env-tunable millisecond budget; `0` disables. Malformed values fall back. */
function gatewayEnvMs(name: string, fallback: number): number {
  const raw = process.env[name]?.trim()
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  // Above MAX_TIMER_DELAY_MS, Node clamps the setTimeout to 1 ms: an
  // out-of-range value would abort immediately, not wait longer.
  return Number.isFinite(n) && n >= 0 && n <= MAX_TIMER_DELAY_MS ? n : fallback
}

export interface GatewayConfig {
  url: string
  apiKey: string
}

interface GatewayFileShape {
  url?: unknown
  apiKey?: unknown
  key?: unknown
}

let cachedFile: { at: number; value: GatewayFileShape } | undefined

function readGatewayFile(): GatewayFileShape {
  const now = Date.now()
  if (cachedFile !== undefined && now - cachedFile.at < 3000) return cachedFile.value
  let value: GatewayFileShape = {}
  try {
    const path = GATEWAY_CONFIG_PATH()
    if (existsSync(path)) {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) value = parsed as GatewayFileShape
    }
  } catch {
    value = {}
  }
  cachedFile = { at: now, value }
  return value
}

/** Invalidate the 3 s config memo (tests / after rewriting ~/.dsh/doubao-gw.json). */
export function invalidateGatewayConfig(): void {
  cachedFile = undefined
}

export function gatewayConfig(): GatewayConfig {
  const file = readGatewayFile()
  const envUrl = (process.env.DOUBAO_GW_URL ?? '').trim()
  const fileUrl = typeof file.url === 'string' ? file.url.trim() : ''
  const url = (envUrl || fileUrl || DEFAULT_GATEWAY_URL).replace(/\/+$/, '') || DEFAULT_GATEWAY_URL
  let apiKey = (process.env.DOUBAO_GW_API_KEY ?? '').trim()
  if (apiKey === '') {
    const fromFile = typeof file.apiKey === 'string' ? file.apiKey : (typeof file.key === 'string' ? file.key : '')
    apiKey = fromFile.trim()
  }
  if (apiKey === '') {
    const keyFile = (process.env.DOUBAO_GW_KEY_FILE ?? '').trim()
    if (keyFile !== '' && existsSync(keyFile)) {
      try {
        apiKey = readFileSync(keyFile, 'utf8').trim()
      } catch {
        apiKey = ''
      }
    }
  }
  return { url, apiKey }
}

/**
 * Whether the plugin's upstream egress is managed (goes through doubao-gw or the
 * ACP CLI) rather than the original in-plugin direct path.
 *
 * ON by default. `DSH_DOUBAO_UPSTREAM=direct` — or `DSH_DOUBAO_GATEWAY=0` — or
 * `DSH_DOUBAO_TRANSPORT=direct` restores the direct egress. Quota and model
 * discovery consume this, so it must honour the SAME override variables as the
 * chat dispatcher (CodeRabbit: a `DSH_DOUBAO_TRANSPORT=direct` switch that only
 * chat obeys would leave the quota gate reading the gateway account). `acp` also
 * counts as managed: quota/models still ride the gateway's HTTP endpoints, which
 * the ACP CLI does not implement.
 */
export function gatewayEnabled(): boolean {
  const up = (process.env.DSH_DOUBAO_UPSTREAM ?? '').trim().toLowerCase()
  // An explicit DSH_DOUBAO_UPSTREAM wins over DSH_DOUBAO_GATEWAY (useful for tests/tools).
  if (up === 'gateway' || up === 'gw' || up === 'on' || up === '1' || up === 'acp' || up === 'cli') return true
  if (up === 'direct' || up === 'native' || up === 'off' || up === '0') return false
  const tr = (process.env.DSH_DOUBAO_TRANSPORT ?? '').trim().toLowerCase()
  if (tr === 'gateway' || tr === 'gw' || tr === 'acp' || tr === 'cli' || tr === 'on' || tr === '1') return true
  if (tr === 'direct' || tr === 'native' || tr === 'off' || tr === '0') return false
  const gw = (process.env.DSH_DOUBAO_GATEWAY ?? '').trim().toLowerCase()
  if (gw === '0' || gw === 'false' || gw === 'off' || gw === 'no') return false
  return true
}

/** Synthetic credentials so the shim's credential/roster checks pass without a plugin browser login. */
export function gatewayCredentials(): DoubaoCredentials {
  return { ok: true, header: '', pairs: new Map<string, string>() }
}

function authHeaders(cfg: GatewayConfig, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${cfg.apiKey}`, ...extra }
}

/** Cheap reachability + auth probe for doctor / cli. */
export async function gatewayProbe(signal?: AbortSignal): Promise<{ ok: boolean; detail: string }> {
  const cfg = gatewayConfig()
  try {
    const health = await fetch(`${cfg.url}/healthz`, signal === undefined ? {} : { signal })
    if (!health.ok) return { ok: false, detail: `doubao-gw HTTP ${health.status}` }
    const body = (await health.json()) as {
      ok?: boolean
      identity?: { ok?: boolean; source?: string; cookie_count?: number }
      catalog?: { count?: number; work_count?: number; chat_count?: number }
      accounts?: { count?: number; eligible?: number }
    }
    if (body.ok !== true) return { ok: false, detail: 'doubao-gw health is not ok' }
    if (cfg.apiKey === '') return { ok: false, detail: `doubao-gw reachable at ${cfg.url}, but no API key configured (${GATEWAY_CONFIG_PATH()})` }
    const models = await fetch(`${cfg.url}/v1/models`, { headers: authHeaders(cfg), ...(signal === undefined ? {} : { signal }) })
    if (!models.ok) return { ok: false, detail: `doubao-gw API key rejected (HTTP ${models.status})` }
    return {
      ok: true,
      detail: `doubao-gw ${cfg.url} · 身份 ${body.identity?.ok === true ? `ok (${body.identity.source ?? '?'})` : 'missing'} · 模型 ${body.catalog?.count ?? 0}`
        + ` · 账号 ${body.accounts?.eligible ?? 0}/${body.accounts?.count ?? 0}`,
    }
  } catch (error) {
    return { ok: false, detail: `doubao-gw 不可达 (${cfg.url}): ${(error as Error).message}` }
  }
}

export interface GatewayModelInfo {
  id: string
  name?: string
  display_name?: string
  mode?: string
  mode_id?: string
  agent_mode?: number
  menu_type?: string
  task_only?: boolean
  alias?: boolean
  root?: string
  doubao_model_item_key?: string
  rate?: { text?: string; kind?: string }
  reasoning?: { default?: number; options?: Array<{ level?: number; name?: string }> }
}

/** Fetch `/v1/models?include_keys=1`; returns undefined on any failure (caller keeps the last catalog). */
export async function gatewayListModels(signal?: AbortSignal): Promise<GatewayModelInfo[] | { error: string }> {
  const cfg = gatewayConfig()
  if (cfg.apiKey === '') return { error: 'doubao-gw API key 未配置' }
  try {
    const res = await fetch(`${cfg.url}/v1/models?include_keys=1`, { headers: authHeaders(cfg), ...(signal === undefined ? {} : { signal }) })
    if (!res.ok) return { error: `doubao-gw /v1/models HTTP ${res.status}` }
    const body = (await res.json()) as { data?: unknown }
    if (!Array.isArray(body.data)) return { error: 'doubao-gw /v1/models returned no data' }
    return body.data as GatewayModelInfo[]
  } catch (error) {
    return { error: (error as Error).message }
  }
}

/** Raw quota payload from the gateway (/v1/quota) so doubao-quota's existing parser works unchanged. */
export async function gatewayQuotaFetch(
  options: { signal?: AbortSignal } = {},
): Promise<{ ok: true; payload: unknown } | { ok: false; error: string }> {
  const cfg = gatewayConfig()
  if (cfg.apiKey === '') return { ok: false, error: 'doubao-gw API key 未配置' }
  try {
    const res = await fetch(`${cfg.url}/v1/quota`, {
      headers: authHeaders(cfg),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let detail = `HTTP ${res.status}`
      try {
        const parsed = JSON.parse(text) as { error?: { message?: string } }
        if (typeof parsed.error?.message === 'string' && parsed.error.message !== '') detail = parsed.error.message
      } catch { /* keep HTTP status */ }
      return { ok: false, error: `doubao-gw 额度接口失败: ${detail}` }
    }
    const payload: unknown = await res.json()
    return { ok: true, payload }
  } catch (error) {
    return { ok: false, error: `doubao-gw 额度接口不可达: ${(error as Error).message}` }
  }
}

/** Constructor shape of DoubaoUpstreamError (passed in to avoid a runtime import cycle). */
export type GatewayErrorCtor = new (
  message: string,
  code?: number,
  rateLimited?: boolean,
  meta?: {
    httpStatus?: number
    transport?: boolean
    truncated?: boolean
    kind?: DoubaoErrorKind
    local?: boolean
    retryAfterMs?: number
  },
) => DoubaoUpstreamError

interface GatewayErrorPayload {
  error?: {
    message?: unknown
    code?: unknown
    type?: unknown
    upstream?: { kind?: unknown; http_status?: unknown; upstream_code?: unknown }
  }
}

function gatewayFailure(
  status: number,
  bodyText: string,
  ErrorCtor: GatewayErrorCtor,
  retryAfterSeconds?: number,
): DoubaoUpstreamError {
  let code = ''
  let numericCode: number | undefined
  let kind = ''
  let message = ''
  try {
    const parsed = JSON.parse(bodyText) as GatewayErrorPayload
    if (parsed.error !== undefined) {
      if (typeof parsed.error.message === 'string') message = parsed.error.message
      if (typeof parsed.error.code === 'string') code = parsed.error.code
      // CodeRabbit round 25: the producer (_SseWriter.error) fills `code` with
      // `error.code or error.kind`, which can be a NUMERIC Doubao business code
      // (e.g. 710020202) rather than a string kind. Preserve it so a terminal
      // business rejection wrapped in an SSE error frame is not flattened.
      if (typeof parsed.error.code === 'number') numericCode = parsed.error.code
      if (typeof parsed.error.upstream?.kind === 'string') kind = parsed.error.upstream.kind
    }
  } catch {
    message = bodyText.slice(0, 300)
  }
  if (message === '') message = `doubao-gw HTTP ${status}${code === '' ? '' : ` (${code})`}`
  const retry = retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
    ? { retryAfterMs: retryAfterSeconds * 1000 }
    : {}
  // CodeRabbit round 25/26: classify the known terminal NUMERIC business codes so
  // a business rejection carried in an SSE error frame (synthetic 502) is not
  // flattened into a generic retryable upstream 5xx and resent by the dispatch
  // layer. Setting only the code lets classifyDoubaoFailure derive the terminal
  // kind from its code rules; 710020202 (invalid param) has no kind rule of its
  // own and is caught by isInvalidParamFailure in the dispatch gate.
  switch (numericCode) {
    case 710020202:
      return new ErrorCtor(message, 710020202, false, { httpStatus: status, kind: 'upstream' })
    case 710022004:
      // CodeRabbit round 26: 710022004 doubles as the slider-verify challenge and
      // plain throttling. upstream.kind disambiguates (verify → rate_limited so
      // the user is sent to clear the slider, else throttled to pause the
      // account), mirroring the string-code cases below. Both stay non-retryable.
      return kind === 'verify'
        ? new ErrorCtor(message, 710022004, true, { httpStatus: status, kind: 'rate_limited', ...retry })
        : new ErrorCtor(message, 710022004, false, { httpStatus: status, kind: 'throttled', ...retry })
    case 710012001:
    case 712017004:
    case 710010702:
      return new ErrorCtor(message, numericCode, false, { httpStatus: status })
    default:
      break
  }
  switch (code) {
    case 'upstream_verify_required':
      return new ErrorCtor(message, 710022004, true, { httpStatus: status, kind: 'rate_limited', ...retry })
    case 'upstream_rate_limited':
      return new ErrorCtor(message, 710022004, false, { httpStatus: status, kind: 'throttled', ...retry })
    case 'upstream_auth_failed':
    case 'identity_unavailable':
    case 'all_accounts_cooling':
    case 'session_account_conflict':
      return new ErrorCtor(message, 710012001, false, { httpStatus: status, kind: 'session_dead', ...retry })
    case 'upstream_quota_exceeded':
    case 'upstream_plan_restricted':
      return new ErrorCtor(message, undefined, true, { httpStatus: status, kind: 'quota_exhausted' })
    case 'content_blocked':
      return new ErrorCtor(message, undefined, false, { httpStatus: status, kind: 'content_blocked' })
    case 'upstream_invalid_param':
    case 'attachments_not_supported':
    case 'invalid_reasoning_effort':
    case 'model_disabled':
    case 'unsupported_parameter':
    case 'invalid_request_error':
    case 'missing_model':
    case 'invalid_messages':
      return new ErrorCtor(message, 710020202, false, { httpStatus: status, kind: 'upstream' })
    case 'upstream_unreachable':
    case 'upstream_timeout':
    case 'upstream_protocol_error':
      return new ErrorCtor(message, undefined, false, { httpStatus: status, kind: 'network', ...retry })
    default:
      break
  }
  if (kind === 'verify') return new ErrorCtor(message, 710022004, true, { httpStatus: status, kind: 'rate_limited' })
  if (kind === 'rate_limit') return new ErrorCtor(message, 710022004, false, { httpStatus: status, kind: 'throttled' })
  if (kind === 'auth') return new ErrorCtor(message, 710012001, false, { httpStatus: status, kind: 'session_dead' })
  if (status === 401 || status === 403) return new ErrorCtor(message, 710012001, false, { httpStatus: status, kind: 'session_dead' })
  if (status === 429) return new ErrorCtor(message, 710022004, false, { httpStatus: status, kind: 'throttled' })
  if (status === 504) return new ErrorCtor(message, undefined, false, { httpStatus: status, kind: 'network' })
  return new ErrorCtor(message, undefined, false, { httpStatus: status, kind: 'upstream' })
}

interface StreamDelta {
  role?: unknown
  content?: unknown
  reasoning_content?: unknown
  tool_calls?: unknown
}

/**
 * One gateway chat turn, translated back into the DoubaoChatResult / StreamCallbacks
 * contract the shim consumes. Stateless: full prompt is sent every time; no
 * conversation ids, no stop endpoint (closing the socket aborts the gateway turn).
 */
/** Cache of `/v1/models` display names (gateway id -> CLI display name). */
let catalogNames: { fetchedAt: number; names: Map<string, string> } | undefined

/** Resolve the CLI display name for a gateway model id, best-effort. */
export async function gatewayModelDisplayName(modelId: string): Promise<string | undefined> {
  try {
    const now = Date.now()
    if (catalogNames === undefined || now - catalogNames.fetchedAt > 5 * 60_000) {
      const cfg = gatewayConfig()
      const res = await fetch(`${cfg.url}/v1/models`, { headers: authHeaders(cfg), signal: AbortSignal.timeout(5_000) })
      if (!res.ok) return undefined
      const body = await res.json() as { data?: Array<{ id?: unknown; name?: unknown }> }
      const names = new Map<string, string>()
      for (const row of Array.isArray(body.data) ? body.data : []) {
        if (typeof row.id === 'string' && typeof row.name === 'string') names.set(row.id, row.name)
      }
      catalogNames = { fetchedAt: now, names }
    }
    return catalogNames.names.get(modelId)
  } catch {
    return undefined
  }
}

export async function gatewayStreamChat(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    credentials?: DoubaoCredentials
  } = {},
  ErrorCtor?: GatewayErrorCtor,
): Promise<DoubaoChatResult> {
  if (ErrorCtor === undefined) throw new Error('doubao-gw: missing upstream error constructor')
  const cfg = gatewayConfig()
  if (cfg.apiKey === '') {
    throw new ErrorCtor(
      `doubao-gw API key 未配置：请写入 ${GATEWAY_CONFIG_PATH()}（{"url","apiKey"}）或设置 DOUBAO_GW_API_KEY`,
      710012001,
      false,
      { kind: 'session_dead' },
    )
  }
  const skill = options.skill
  const rawModel = options.modelKey ?? (skill === 'imageGen' ? SKILL_CARRIER_MODEL_ID : DOUBAO_DEFAULT_MODEL_ID)
  const model = rawModel === DOUBAO_IMAGE_MODEL_ID ? SKILL_CARRIER_MODEL_ID : rawModel
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    ...authHeaders(cfg),
  }
  if (skill !== undefined) headers['x-doubao-skill'] = skill
  if (typeof options.deepThink === 'boolean') headers['x-doubao-deep-think'] = options.deepThink ? '1' : '0'

  const requestBody: Record<string, unknown> = {
    model,
    stream: true,
    messages: [{ role: 'user', content: prompt }],
  }
  if (options.reasoningLevel !== undefined) requestBody.reasoning_effort = options.reasoningLevel

  let response: Response
  try {
    response = await fetch(`${cfg.url}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(requestBody),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
  } catch (error) {
    if (options.signal?.aborted === true) throw error
    throw new ErrorCtor(`doubao-gw 请求失败: ${(error as Error).message ?? String(error)}`, undefined, false, {
      transport: true,
      kind: 'network',
    })
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    const retryHeader = response.headers.get('retry-after')
    const retrySeconds = retryHeader === null ? undefined : Number(retryHeader)
    throw gatewayFailure(response.status, text, ErrorCtor, retrySeconds)
  }
  const reader = response.body?.getReader()
  if (reader === undefined) {
    throw new ErrorCtor('doubao-gw returned an empty response body', undefined, false, { kind: 'upstream' })
  }

  let content = ''
  let reasoning = ''
  /** Server-side conversation id echoed by doubao-gw for CLI handoff. */
  let conversationId = ''
  const images: DoubaoImage[] = []
  const seenUrls = new Set<string>()
  let accepted = false
  let turnIdsPublished = false
  /**
   * Publish the synthetic gateway ACK (used by the shim's turn stopper) only
   * after a callback REPORTED an actual delivery (CodeRabbit round 18).
   * Publishing it on the first undelivered delta made the shim clear a claimed
   * turn id on retry while the abandoned turn was never stopped; an
   * undelivered attempt now has no turn id to clear, and a retry after a
   * timeout cannot orphan it. onAccepted still fires at the first event so
   * buffered prose can flush.
   */
  const publishTurnIds = (): void => {
    if (turnIdsPublished) return
    turnIdsPublished = true
    options.callbacks?.onTurnIds?.({ conversationId: 'doubao-gw', questionId: `doubao-gw-${randomUUID()}` })
  }
  /**
   * Set when a callback REPORTED the delta was written to the end client
   * (CodeRabbit rounds 14/15): the local buffers and the cached image URLs are
   * NOT client-visible — images ship with the RESULT after a successful
   * return, non-stream callers get no onText/onThinking at all, and an
   * activity-only listener reports nothing. The partial-answer check in the
   * transport catch counts THIS.
   */
  let deliveredViaCallbacks = false
  /**
   * CodeRabbit round 27: set when the gateway's `doubao_tool_activity` frame
   * arrives — the turn already ran a REAL tool (a side effect). A later stream
   * failure WITHOUT an error frame (connection reset, silence timeout) carries
   * no truncated flag, so this is what stops the dispatch resend from
   * re-running the tool.
   */
  let toolActivity = false
  const accept = (): void => {
    if (accepted) return
    accepted = true
    if (options.callbacks?.onAccepted?.() === true) deliveredViaCallbacks = true
  }
  const handleEvent = (data: string): void => {
    const trimmed = data.trim()
    if (trimmed === '' || trimmed === '[DONE]') return
    let payload: unknown
    try {
      payload = JSON.parse(trimmed)
    } catch {
      return
    }
    if (payload === null || typeof payload !== 'object') return
    const record = payload as {
      error?: unknown
      choices?: unknown
      doubao_images?: unknown
      doubao_conversation_id?: unknown
      doubao_tool_activity?: unknown
    }
    if (typeof record.doubao_conversation_id === 'string' && record.doubao_conversation_id !== '') {
      conversationId = record.doubao_conversation_id
    }
    if (record.doubao_tool_activity === true) toolActivity = true
    if (record.error !== undefined) {
      const failure = gatewayFailure(502, JSON.stringify({ error: record.error }), ErrorCtor)
      // CodeRabbit round 25: the gateway marks an error truncated when the turn
      // already ran a tool (a real side effect) or delivered answer content
      // before failing. A dispatch resend would re-execute the tool or repeat
      // output, so carry the flag onto the error — the gateway dispatch retry
      // honors !error.truncated.
      const errRec = record.error as { truncated?: unknown }
      if (errRec.truncated === true) {
        throw new ErrorCtor(failure.message, failure.code, failure.rateLimited, {
          ...(failure.kindHint === undefined ? {} : { kind: failure.kindHint }),
          ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
          ...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
          truncated: true,
        })
      }
      throw failure
    }
    if (Array.isArray(record.doubao_images)) {
      let fresh = false
      for (const url of record.doubao_images) {
        if (typeof url === 'string' && url !== '' && !seenUrls.has(url)) {
          seenUrls.add(url)
          images.push({ url })
          fresh = true
        }
      }
      if (fresh) accept()
    }
    const choices = Array.isArray(record.choices) ? record.choices : []
    const choice = choices[0]
    if (choice === null || typeof choice !== 'object') return
    const choiceRecord = choice as { delta?: unknown; finish_reason?: unknown }
    const delta = choiceRecord.delta !== null && typeof choiceRecord.delta === 'object'
      ? choiceRecord.delta as StreamDelta
      : undefined
    if (delta !== undefined) {
      if (typeof delta.role === 'string' && delta.role !== '') accept()
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
        accept()
        reasoning += delta.reasoning_content
        if (options.callbacks?.onThinking?.(delta.reasoning_content) === true) {
          deliveredViaCallbacks = true
          publishTurnIds()
        }
      }
      if (typeof delta.content === 'string' && delta.content !== '') {
        accept()
        content += delta.content
        if (options.callbacks?.onText?.(delta.content, 'chunk') === true) {
          deliveredViaCallbacks = true
          publishTurnIds()
        }
      }
    }
  }

  // Per-read idle budgets, the rule magpie-doubao-work-auth settled on: every
  // chunk the gateway sends renews the deadline, so a long task that only
  // occasionally emits is never cut off mid-run; a dead socket still surfaces
  // instead of hanging the turn forever. Both are env-tunable; 0 disables.
  const firstEventMs = gatewayEnvMs('DSH_DOUBAO_GATEWAY_FIRST_EVENT_MS', 240_000)
  const idleMs = gatewayEnvMs('DSH_DOUBAO_GATEWAY_IDLE_MS', 1_800_000)
  try {
    for await (const frame of readFrames(reader, {
      firstEventMs,
      idleMs,
      // Any socket activity — data frames OR `: keepalive` comments — renews
      // the shim's request-lifecycle idle timer. The frame parser drops
      // comments, so without this a heartbeat-only turn would still be
      // aborted by the lifecycle budget even though the socket is alive.
      onChunk: () => { options.callbacks?.onEvent?.('gateway-activity') },
    })) {
      // [DONE] terminates the OpenAI stream: stop reading and let the
      // generator cleanup cancel the body. Trailing keepalive/garbage (or an
      // overflow with no newline) must not turn a completed answer into an
      // error (CodeRabbit PR #33).
      if (frame.data.trim() === '[DONE]') break
      handleEvent(frame.data)
    }
  } catch (error) {
    // Once the client has seen output, EVERY later failure is a truncated
    // answer — not only silence/overflow (CodeRabbit round 16). A generic
    // socket reset (or an SSE error frame) after a delivered delta must not
    // stay retryable/transport: the dispatch retry would resend the turn and
    // repeat visible output. Drop transport/httpStatus and keep only the
    // classification metadata. With nothing delivered, silence/overflow and
    // transport resets remain retryable recoveries.
    // CodeRabbit round 27: a recorded TOOL ACTIVITY (the gateway's
    // doubao_tool_activity frame) is a real side effect, exactly like
    // delivered output — a resend would re-run the tool. Every failure after
    // it is truncated, not only ones carrying an error frame.
    if ((deliveredViaCallbacks || toolActivity) && options.signal?.aborted !== true) {
      const upstream = error instanceof Error && error.name === 'DoubaoUpstreamError'
        ? error as DoubaoUpstreamError
        : undefined
      const message = upstream?.message ?? ((error as Error)?.message ?? String(error))
      throw new ErrorCtor(message, upstream?.code, upstream?.rateLimited === true, {
        ...(upstream?.kindHint === undefined ? {} : { kind: upstream.kindHint }),
        ...(upstream?.retryAfterMs === undefined ? {} : { retryAfterMs: upstream.retryAfterMs }),
        truncated: true,
      })
    }
    if (error instanceof StreamSilenceError || error instanceof StreamParseOverflowError) {
      // Partial-answer contract (CodeRabbit PR #33, major): a silence timeout
      // or an overflow is a TRANSPORT failure, not a risk-control hit — the
      // old conversion passed `retryable` into the `rateLimited` slot, cooling
      // the account for minutes as if the slider had fired. Delivered via
      // callbacks / tool activity is handled above; nothing delivered →
      // retryable transport failure.
      throw new ErrorCtor(error.message, undefined, false, { transport: true, kind: 'network' })
    }
    if (error instanceof Error && error.name === 'DoubaoUpstreamError') throw error
    if (options.signal?.aborted === true) throw error
    // CodeRabbit round 27: a bare stream-read failure after tool activity is
    // truncated (side effect already ran), not a retryable transport error.
    throw new ErrorCtor(`doubao-gw 流读取失败: ${(error as Error).message ?? String(error)}`, undefined, false, toolActivity
      ? { truncated: true }
      : { transport: true, kind: 'network' })
  } finally {
    try {
      reader.releaseLock()
    } catch {
      /* already released */
    }
  }

  if (content === '' && reasoning === '' && images.length === 0) {
    throw new ErrorCtor('doubao-gw 返回了空回复', undefined, false, { kind: 'upstream' })
  }
  // Bind the server-side conversation to this DSH conversation so the next
  // ACP turn can hand it off to `doubao --resume` without declaring a model.
  if (conversationId !== '' && options.conversationId !== undefined) {
    const displayName = await gatewayModelDisplayName(String(requestBody.model ?? ''))
    rememberGatewayConversation(options.conversationId, conversationId, displayName)
  }
  return {
    text: content,
    ...(conversationId === '' ? {} : { conversationId }),
    ...(reasoning === '' ? {} : { reasoningText: reasoning }),
    thinking: reasoning !== '',
    images,
  }
}

/** Test hook: reset the memoised config file read. */
export function __resetGatewayConfigCacheForTests(): void {
  cachedFile = undefined
}
