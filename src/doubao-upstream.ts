/**
 * Doubao upstream client.
 *
 * Endpoint: POST https://www.doubao.com/chat/completion
 *
 * Three request details decide whether the call succeeds or is challenged with
 * a slider CAPTCHA (verified in M2 — getting any of them wrong silently turns a
 * working session into `710022004 rate limited`):
 *
 *   1. User-Agent must carry the `SamanthaDoubao/<version>` suffix.
 *   2. Referer must be the `chrome://doubao-chat/` scheme, NOT an https URL.
 *   3. sec-ch-ua must use the real client-hints brand string.
 *
 * No `a_bogus` signature is required; the server accepts a cookie-authenticated
 * request without it.
 *
 * The response is a ByteDance-specific streaming variant, NOT standard SSE.
 * Frames are three lines — `id:`, `event:`, `data:` — followed by a blank
 * line, so a generic `data:`-only SSE parser silently drops everything.
 */
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { hostname, homedir, tmpdir } from 'node:os'
import { homeDir } from './doubao-profile.ts'
import { quotaNoticeBackoffMs, spentNotice } from './doubao-quota-notice.ts'
import {
  nextAttempt,
  pageEligible,
  planAttempts,
  primaryEgress,
  type PlannedAttempt,
  type RouteFacts,
  type RouteFailure,
} from './doubao-route.ts'
import {
  parseFrames,
  readFrames,
  settleStream,
  StreamSilenceError,
  StreamParseOverflowError,
  type StreamFrame,
} from './doubao-stream.ts'
import {
  createThinkingLoopGuard,
  thinkingGuardEnabled,
  type ThinkingLoopGuard,
} from './doubao-thinking-guard.ts'
import {
  browserRelayAvailable,
  browserRelayChat,
  browserRelayEnabled,
} from './doubao-browser-relay.ts'
import { gatewayProbe, gatewayStreamChat } from './doubao-gateway.ts'
import { MAX_TIMER_DELAY_MS } from './doubao-http-response.ts'
import { managedEgress, transportMode } from './doubao-transport.ts'
import { acpStreamChat } from './doubao-acp-chat.ts'
import {
  DesktopBridgeError,
  desktopBridgeEnabled,
  desktopChat,
  desktopDraw,
  type DesktopRead,
} from './doubao-desktop.ts'
import { dirname, isAbsolute, join, relative as relativeTo } from 'node:path'
import {
  findDoubaoUserDataDir,
  loadBrowserCredentials,
  loadDoubaoCredentials,
  saveBrowserCredentials,
  CORE_AUTH_COOKIE_NAMES,
  REQUIRED_COOKIE_NAMES,
  type DoubaoCredentials,
} from './doubao-auth.ts'
import {
  CHAT_AGENT_MODE,
  TASK_AGENT_MODE,
  CREATION_BLOCK_TYPE,
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_IMAGE_MODEL_ID,
  type DoubaoSkillName,
  findDoubaoModel,
  findReasoningLevel,
  inputSkillOf,
  isTaskModel,
  levelIdOf,
  needDeepThinkValue,
  TASK_RUNTIME_LOCAL_PC,
  TASK_SANDBOX_AUTH_ALLOW_ALL,
} from './doubao-catalog.ts'

import { taskWorkspaceOperationsToDshCalls } from './doubao-tools.ts'
import type { EmulatedToolCall, InboundTool } from './doubao-tools.ts'
import { peekModels } from './doubao-discovery.ts'

export const CHAT_ENDPOINT = 'https://www.doubao.com/chat/completion'
export const QUOTA_ENDPOINT =
  'https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/'
export const ACCOUNT_ENDPOINT = 'https://www.doubao.com/passport/account/info/v2/'
export const TOOL_LOCAL_ACK_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/msg/ack'
export const TOOL_LOCAL_UPLOAD_ENDPOINT =
  'https://www.doubao.com/alice/office/tool_local/upload_command_result'
export const TOOL_LOCAL_COMPLETE_ENDPOINT =
  'https://www.doubao.com/alice/office/tool_local/msg/complete'
export const ACTION_BAR_BRIEF_LIST_ENDPOINT =
  'https://www.doubao.com/alice/slot/action_bar_v3/brief_list'
export const BREAK_STREAM_ENDPOINT = 'https://www.doubao.com/im/message/break_stream_msg'
/** Own timeout for the fire-and-forget stop; never inherits the turn's signal. */
const STOP_GENERATION_TIMEOUT_MS = 5_000

/**
 * Client version strings. These are the desktop app build this was last
 * verified against (M9), and they MOVE with every Doubao release — a newer app
 * sends different values here and a very old one will eventually stop being
 * accepted. Re-check them whenever Doubao auto-updates; the risk-control layer
 * compares them against the session it sees.
 */
export const DOUBAO_VERSION = '2.31.4'
export const RUNTIME_VERSION = '3.39.0'
const CHROMIUM_VERSION = '147.0.7727.149'

/**
 * Frozen, non-secret client identity.
 *
 * These are constant across Doubao sessions and are NOT credentials. Keeping
 * them fixed is what makes an external request look like the same install to
 * the risk-control layer.
 */
export const CLIENT_PARAMS = {
  aid: '582478',
  real_aid: '582478',
  version_code: '20800',
  pc_version: DOUBAO_VERSION,
  device_id: '2697515174213273',
  tea_uuid: '2697515174213273',
  web_id: '7677868049198630415',
  fp: 'verify_2697515174213273',
  chromium_version: CHROMIUM_VERSION,
  runtime_version: RUNTIME_VERSION,
  channel: 'win',
  language: 'zh',
  region: 'CN',
  sys_region: 'CN',
  tz_name: 'Asia/Shanghai',
  pkg_type: 'release_version',
  client_platform: 'pc_client',
  device_platform: 'web',
  doubao_device_platform: 'desktop',
  web_platform: 'desktop',
  samantha_web: '1',
  'use-olympus-account': '1',
} as const

/**
 * Optional fingerprint captured from the SAME browser profile that produced the
 * QR-login cookies. This is local configuration, never credentials.
 *
 * Browser login and request identity are separate: a web cookie presented with
 * desktop-only ids, UA and Referer is exactly the mismatch that can trigger
 * 710022004. The file lets this machine use its own web ids without hard-coding
 * them into the plugin or changing the login flow.
 */
export interface DoubaoBrowserFingerprint {
  userAgent?: string
  referer?: string
  secChUa?: string
  secChUaMobile?: string
  secChUaPlatform?: string
  acceptLanguage?: string
  query?: Record<string, string>
}

/** Warn at most once per process about a missing web identity. */
let warnedMissingFingerprint = false

function browserFingerprint(): DoubaoBrowserFingerprint | null {
  // Read per request, like doubao-work reads its kept session file. A host
  // process can outlive many re-logins; an old/null cached identity would keep
  // presenting the previous browser (or the desktop fallback) after the user
  // ran `doctor --fingerprint` and proved a newer one.
  try {
    const path = join(homeDir(), '.dsh', 'doubao-browser-fingerprint.json')
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as DoubaoBrowserFingerprint
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (parsed.query === null || typeof parsed.query !== 'object' || Array.isArray(parsed.query)) return null
    if (typeof parsed.userAgent !== 'string' || typeof parsed.referer !== 'string') return null
    return parsed
  } catch {
    return null
  }
}

function clientParam(name: keyof typeof CLIENT_PARAMS): string {
  return browserFingerprint()?.query?.[name] ?? CLIENT_PARAMS[name]
}

/** The default Doubao assistant; content routing means the model is chosen server-side. */
export const DEFAULT_BOT_ID = '7338286299411103781'

/** Keep the low-entropy client hints aligned with the UA when an old capture
 *  predates storing them: a macOS browser must not claim to be Windows. */
function platformForUserAgent(userAgent: string | undefined): string {
  const ua = userAgent ?? ''
  if (/Macintosh|Mac OS X/i.test(ua)) return '"macOS"'
  if (/(Linux|X11)/i.test(ua) && !/Android/i.test(ua)) return '"Linux"'
  return '"Windows"'
}

/** Headers that make an external request indistinguishable from the app's. */
export function buildHeaders(
  credentials: DoubaoCredentials,
  extra: Record<string, string> = {},
  fingerprint: DoubaoBrowserFingerprint | null = browserFingerprint(),
): Record<string, string> {
  const capturedUserAgent = fingerprint?.userAgent
  return {
    'User-Agent': capturedUserAgent ?? (
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      `Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/${DOUBAO_VERSION}`
    ),
    Referer: fingerprint?.referer ?? 'chrome://doubao-chat/',
    accept: '*/*',
    'accept-language': fingerprint?.acceptLanguage ?? 'zh-CN,zh;q=0.9',
    'sec-ch-ua': fingerprint?.secChUa ?? '"Chromium";v="147", "Not.A/Brand";v="8"',
    'sec-ch-ua-mobile': fingerprint?.secChUaMobile ?? '?0',
    'sec-ch-ua-platform': fingerprint?.secChUaPlatform ?? platformForUserAgent(capturedUserAgent),
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'agw-js-conv': 'str',
    'x-flow-trace': `${randomUUID().replace(/-/g, '')}-${randomUUID().replace(/-/g, '')}-01`,
    'last-event-id': 'undefined',
    // Rotate cookies the server handed back on earlier responses
    // (x-ms-token / bd_sso_hi3jfd) so a long-lived session stays valid.
    cookie: applyRenewals(credentials.header),
    ...extra,
  }
}

export function buildQueryUrl(
  endpoint: string,
  msToken?: string,
  fingerprint: DoubaoBrowserFingerprint | null = browserFingerprint(),
): string {
  // A browser profile supplies the complete non-secret query shape. Do not merge
  // desktop-only fields into it: aid/web_id/fp/platform must stay one identity.
  const base = fingerprint?.query ?? CLIENT_PARAMS
  const params = new URLSearchParams({ ...base, web_tab_id: randomUUID() })
  if (msToken) params.set('msToken', msToken)
  return `${endpoint}?${params.toString()}`
}

export interface DoubaoMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface DoubaoUsage {
  /** Input + output token accounting when the server reports it. */
  promptTokens?: number
  completionTokens?: number
}

/** Server-reported context window breakdown from Doubao's `context_window_usage`. */
export interface DoubaoContextWindowUsage {
  systemPrompt: number
  messages: number
  skills: number
  tools: number
  totalWindowSize: number
  /** Sum of systemPrompt + messages + skills + tools reported by upstream. */
  totalUsed: number
}

/** Optional timing and window telemetry emitted on upstream SSE frames. */
export interface DoubaoUpstreamTelemetry {
  contextWindowUsage?: DoubaoContextWindowUsage
  ackCostMs?: number
  firstPacketCostMs?: number
  finishTimeMs?: number
  finishReasonChat?: string
}

/** One generated image from a creation block (`block_type: 2074`). */
export interface DoubaoImage {
  /** Server task id for this creation. */
  taskId?: string
  /** Stable asset key, e.g. `tos-cn-i-…/rc_gen_image/<uuid>.jpeg`. */
  key?: string
  /** Best available URL: original > preview > thumb. */
  url: string
  width?: number
  height?: number
}

export interface DoubaoChatResult {
  text: string
  /** Model identifier reported by the server for this reply, if any. */
  model?: string
  conversationId?: string
  messageId?: string
  reasoningText?: string
  /** True when the server routed to a thinking-capable model. */
  thinking: boolean
  /** Tool calls delegated to this request's declared DSH functions. */
  toolCalls?: EmulatedToolCall[]
  /**
   * Images produced by a skill turn (`input_skill: imageGen`).
   *
   * Empty unless the request asked for a creation. The URLs are signed but
   * long-lived (`x-expires` in 2037 on the captured ones), so they can be
   * handed straight to the user or downloaded.
   */
  images: DoubaoImage[]
  /**
   * The agent the server says served this turn (`intention_agent_name`).
   *
   * Not a model identifier — it names the server-side AGENT, which is how a
   * 「工作任务」 turn becomes visible at all: chat turns and task turns use the
   * same endpoint and the same stream, and this field is the only read-back
   * evidence of which one was actually used.
   */
  intentionAgent?: string
  /** Server-side telemetry parsed from `ext.context_window_usage` and timing tags. */
  telemetry?: DoubaoUpstreamTelemetry
}

/**
 * Extra evidence about a failure, carried on the error itself.
 *
 * Classification needs more than the business code: an HTTP status, whether
 * the transport (fetch/reader) failed, and whether the answer was cut off all
 * map to different kinds and different retry decisions. Keeping that evidence
 * on the error means the classifier never has to re-derive it from a message
 * string, and a throw site can declare its own class when the shape is
 * unusual (`kind`).
 */
export interface DoubaoUpstreamErrorMeta {
  /** HTTP status of the failing response, when there was one. */
  httpStatus?: number
  /** The socket/fetch itself failed — the server never answered. */
  transport?: boolean
  /** The stream ended before the reply did: the answer is partial. */
  truncated?: boolean
  /** Classify as this kind regardless of code/status. */
  kind?: DoubaoErrorKind
  /**
   * The plugin refused the turn locally, before any byte reached the network.
   *
   * Needed because a local cooldown reuses the upstream risk-control code and
   * message shape: without this flag a blocked retry looks identical to a fresh
   * challenge, and recovery logic would try to "rescue" a turn that never ran.
   */
  local?: boolean
  /** Milliseconds a caller should wait before retrying, when known. */
  retryAfterMs?: number
  /**
   * The failure came from the opt-in desktop-client bridge.
   *
   * Its statuses (400 for an oversized prompt, 401 for a signed-out window, 504
   * for a stalled UI) describe the CLIENT, not Doubao's API, so the HTTP
   * boundary has to keep them instead of collapsing everything into 502. In
   * particular a signed-out window is not a dead Plus session and must not
   * revoke the QR login.
   */
  desktop?: boolean
}

export class DoubaoUpstreamError extends Error {
  readonly httpStatus: number | undefined
  readonly transport: boolean
  readonly truncated: boolean
  readonly kindHint: DoubaoErrorKind | undefined
  readonly local: boolean
  readonly retryAfterMs: number | undefined
  readonly desktop: boolean

  constructor(
    message: string,
    readonly code?: number,
    readonly rateLimited = false,
    meta: DoubaoUpstreamErrorMeta = {},
  ) {
    super(message)
    this.name = 'DoubaoUpstreamError'
    this.httpStatus = meta.httpStatus
    this.transport = meta.transport === true
    this.truncated = meta.truncated === true
    this.kindHint = meta.kind
    this.local = meta.local === true
    this.retryAfterMs = meta.retryAfterMs
    this.desktop = meta.desktop === true
  }
}

/** Per-request knobs. Every field is optional and every default reproduces the
 *  desktop app's own behaviour, so an un-parameterised call is unchanged. */
export interface ChatRequestOptions {
  /** Continue an existing conversation instead of opening a new one. */
  conversationId?: string
  /**
   * The `model_item_key` to request — one of {@link DOUBAO_MODELS}.
   *
   * Defaults to 自动, matching what the app sends when the user has not chosen.
   * Forwarded VERBATIM: the values are a mix of string slugs and numeric enums,
   * so they must never be parsed to a number.
   */
  modelKey?: string
  /**
   * Doubao SKILL to run the turn under — the capability axis.
   *
   * Orthogonal to `modelKey`: `imageGen` (3) makes Doubao answer with a
   * creation block (real generated images) while still riding the chat
   * endpoint. Verified live 2026-11-02: `input_skill: {skill_id:"3",
   * skill_type:3}` returns `rc_gen_image/*.jpeg` from Seedream 5.0.
   */
  skill?: DoubaoSkillName
  /**
   * Reasoning effort: `low` | `mid` | `high`, mapping to `reasoning_effort`
   * 3 / 4 / 5.
   *
   * Defaults to 高 (5), the level the desktop app itself starts on. All three
   * values were read off the running client — see {@link DOUBAO_REASONING_LEVELS}.
   */
  reasoningLevel?: 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  /**
   * `option.agent_mode` / `ext.agent_mode`.
   *
   * VERIFIED: the desktop app sends 1 for BOTH ordinary chat and a 「工作任务」
   * (a real 2026-09-15 task request carries 1). Kept explicit so these small
   * integers are never confused with the numeric model keys, which are also
   * small integers.
   */
  agentMode?: number
  /**
   * Images to attach to THIS turn, already uploaded through the official page.
   *
   * Doubao has no base64 or URL channel on `/chat/completion`: an image travels
   * as its own `block_type: 10052` attachment block beside the text block, and
   * the block only names a resource `uri` the object store already holds. The
   * uri is therefore produced by an upload FIRST — see `uploadImageViaPage` —
   * and this option only carries the finished reference.
   *
   * Empty or absent keeps the request byte-identical to a text-only turn.
   */
  images?: DoubaoImageAttachment[]
  /**
   * Raw inbound images for ACP/CLI mode, where the official page upload does
   * not exist. acpStreamChat writes them into the CLI's workspace and asks the
   * CLI's own Read tool to inspect them (verified: Read handles PNG/JPEG and
   * reports exact pixel content).
   */
  inboundImages?: readonly InboundImage[]
  /**
   * Send the request as a 「工作任务 · 本地电脑」 instead of a plain chat.
   *
   * DEFAULT IS OFF, and it turns on two ways: selecting a 「工作任务」 model
   * (`isTaskModel(modelKey)`) does it implicitly, or setting
   * `DSH_DOUBAO_TASK=1` in the host environment does it explicitly. (This
   * comment used to claim "defaults to true", which was wrong in both
   * directions — `taskModeEnabled` returns `false` when nothing asks for it.)
   *
   * What travels: `ext.general_task_param` as a JSON *string* — the client's own
   * shape, transcribed from a captured request. Its presence is what makes the
   * server treat the turn as a task (the client's `is_general_task` check is
   * `!!ext.general_task_param`); `agent_mode` stays 1.
   */
  taskMode?: boolean
  /**
   * Serve this turn through the official page even though the relay switch is
   * off. Used only by the risk-control rescue, which has already proved that
   * the direct path is being challenged.
   */
  forceRelay?: boolean
  /**
   * The desktop-bridge decision this turn was ADMITTED under.
   *
   * The shim picks credentials from this value before it reads the request body;
   * without passing it down, a turn admitted with the bridge on could be
   * dispatched with it off — carrying the synthetic desktop credentials into the
   * cookie check, which reports `session_dead` for an account that is perfectly
   * valid, and the error path then clears that account's sealed copy. The caller
   * that already decided must say so; a turn that was not admitted keeps reading
   * the live switch.
   */
  desktopBridge?: boolean
  /**
   * Ask for the 深度思考 pass (probe knob; see `buildChatBody`).
   */
  deepThink?: boolean
  /**
   * Continue the conversation named by {@link ChatRequestOptions.conversationId}
   * instead of opening a new one.
   *
   * The client sends `need_create_conversation: false` plus the id it got back;
   * omitting both starts a fresh thread. Set by the shim from its own
   * conversation store (see `doubao-session.ts`).
   */
  continueConversation?: boolean
  /**
   * Directory the task declares as its workspace.
   *
   * The cloud plans against these paths, so they must be real on THIS machine.
   * Defaults to `DSH_DOUBAO_WORKSPACE`, then `process.cwd()`.
   */
  workspace?: string
  /** DSH functions declared on this request; never expanded to undeclared tools. */
  declaredTools?: readonly InboundTool[]
  /**
   * Create the conversation inside a Doubao project.
   *
   * The project must be bound while the conversation is BORN: the client sends
   * `option.conversation_init_option.project_id` and repeats it in
   * `ext.general_task_param.task_input_json.project_context`. A conversation
   * created outside a project cannot be moved in afterwards — the move endpoint
   * rejects it with 712017004 （违反约束条件）, measured 2026-11-29 — so this is the
   * only reliable route. Ignored when {@link conversationId} continues a thread
   * that already has a home.
   */
  project?: ProjectBinding
}

/** A Doubao project, in the two shapes the wire wants it. */
export interface ProjectBinding {
  /** Numeric project id, e.g. `38437326922973186`. */
  projectId: string
  /** Display name, echoed into `project_context`; optional but improves logs. */
  projectName?: string
}

/* ------------------------------------------------------------------ *
 * 「工作任务 · 本地电脑」
 * ------------------------------------------------------------------ */

/**
 * Stable-per-process id that rides along as `client_env_id`.
 *
 * The client generates one per app environment; ours is per host process so a
 * restart looks like a new environment, which is exactly what it is.
 */
const CLIENT_ENV_ID = randomUUID()

/** Whether a request asks for local-PC task mode. Default: OFF — see below. */
export function taskModeEnabled(options: ChatRequestOptions): boolean {
  if (options.taskMode !== undefined) return options.taskMode
  // Selecting a 「工作任务」 model (2.1 Lite = seed-lite-7b, 2.1 Pro = 5, 自动 = 9)
  // automatically switches the turn into task mode (mode_id: "3", agent_mode: 1).
  if (isTaskModel(options.modelKey)) return true
  const flag = process.env.DSH_DOUBAO_TASK
  return flag === undefined ? false : /^(1|true|on|yes)$/i.test(flag.trim())
}

/** The directory this machine declares to the task runtime. */
export function taskWorkspaceOf(options: ChatRequestOptions): string {
  return options.workspace ?? process.env.DSH_DOUBAO_WORKSPACE ?? process.cwd()
}

/**
 * Build `ext.general_task_param` — the field that makes a turn a 工作任务.
 *
 * Transcribed field-for-field from a real 「工作任务 · 本地电脑」 request the
 * desktop client sent on 2026-09-15 (recovered from the app's own IndexedDB
 * message store), then reduced to what is portable:
 *
 *   thread_local_message_id  the local message id being submitted
 *   client_option            the workspace and the sandbox/authorisation policy
 *   runtime_type             2 — Local_PC; the cloud VM would be 1
 *   agent_task_param         the same facts again, device-side
 *   agent_task_param_change  all false: nothing is being switched mid-thread
 *
 * Paths are computed from THIS machine rather than copied, because the cloud
 * plans against them: a workspace that does not exist here would make the task
 * fail inside the runtime instead of at submit time. `local_device_id` and
 * `local_app_id` reuse the frozen client identity already in {@link CLIENT_PARAMS}
 * — the captured request carries the same two values, so they are the same
 * install identity and not per-request state.
 */
export function buildGeneralTaskParam(
  localMessageId: string,
  workspace: string,
  prompt?: string,
  project?: ProjectBinding,
): Record<string, unknown> {
  const userData = findDoubaoUserDataDir()
  const agentWorkspace = userData === undefined
    ? join(tmpdir(), 'dsh-doubao-agent-workspace')
    : join(userData, 'Default', '.doubao', 'agent_mode', 'workspace')
  const taskInput = prompt === undefined
    ? undefined
    : JSON.stringify({
        text: prompt,
        files: [],
        skills: [],
        ...(project === undefined
          ? {}
          : {
              agents_md: { files: [], state: 2 },
              project_context: {
                project_id: project.projectId,
                project_name: project.projectName ?? '',
                projectUserRole: 'owner',
                folders: [],
              },
            }),
      })
  return {
    thread_local_message_id: [localMessageId],
    client_option: {
      shared_folder_path: [workspace, agentWorkspace],
      enable_sandbox: true,
      os: process.platform === 'win32' ? 'Windows' : process.platform,
      client_env_id: CLIENT_ENV_ID,
      sandbox_id: `route-${randomUUID()}`,
      workspace,
      agent_workspace: {
        agent_workspace: agentWorkspace,
        local_skill_paths: [join(homedir(), 'Doubao', 'skills'), join(homedir(), '.agents', 'skills')],
      },
      sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL,
    },
    runtime_type: TASK_RUNTIME_LOCAL_PC,
    need_modify_conversation: false,
    agent_task_param: {
      runtime_type: TASK_RUNTIME_LOCAL_PC,
      device_name: hostname(),
      workspace,
      local_device_id: clientParam('device_id'),
      local_app_id: clientParam('aid'),
      sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL,
    },
    agent_task_param_change: {
      runtime_changed: false,
      device_changed: false,
      sandbox_auth_type_changed: false,
    },
    ...(project === undefined
      ? {}
      : { project_id: project.projectId, project_version: '0' }),
    ...(taskInput === undefined ? {} : { task_input_json: taskInput }),
  }
}

/**
 * Build the request body Doubao's chat endpoint expects.
 *
 * The model and the reasoning effort are each written at TWO locations, because
 * that is what the app does and what upstream reads. Writing only one is
 * silently ignored — the request succeeds and the answer comes from whatever
 * the server last used.
 *
 * `general_task_param` is deliberately absent: it carries the desktop app's
 * local sandbox and workspace paths, none of which apply to an external client,
 * and the endpoint has been observed answering correctly without it.
 */
/**
 * Add the 「生成图片：」 prefix that Doubao's image skill requires.
 *
 * The desktop app gets this for free: its `chat_ability.ability_param` carries
 * `reply_message_format: "生成图片：%s"`, which rewrites the outgoing text before
 * the request leaves. An external client has no such hook, so the same rewrite
 * happens here. Without it the server treats the turn as ordinary chat and
 * answers with prose instead of drawing.
 *
 * Deliberately ONLY the prefix: appending extra instructions makes Doubao read
 * them as part of the subject and drop the picture entirely (measured).
 */
export function withImagePrefix(prompt: string, options: ChatRequestOptions = {}): string {
  const isImageTurn = options.skill === 'imageGen' || options.modelKey === DOUBAO_IMAGE_MODEL_ID
  if (!isImageTurn) return prompt
  if (/^\s*(生成图片|生成一张|画一张|画个|绘制)/.test(prompt)) return prompt
  return `生成图片：${prompt}`
}

/** One already-uploaded image, ready to be referenced by a request block. */
import type { InboundImage } from './doubao-image-input.ts'

export interface DoubaoImageAttachment {
  /** Resource id: `<bucket-or-service>/<object>.png`, exactly as the upload produced. */
  uri: string
  /** Display name the app would show; cosmetic, but the client always sends one. */
  name?: string
  /** Pixel size when known; 0 is accepted and is what an unknown file reports. */
  width?: number
  height?: number
  /** `png` / `jpeg` / `webp` / `gif` — the image_ori format string. */
  format?: string
}

/**
 * Wrap uploaded images into the attachment block the client sends.
 *
 * Transcribed field-for-field from a request captured on 2026-12-06 with one
 * image dropped into the composer: `type: 1` (image), `parse_state: 0`,
 * `review_state: 1`, `upload_status: 1`, `progress: 100`. Sending fewer fields
 * makes the server accept the block but ignore the attachment, which reads as
 * "the model cannot see images" rather than as a malformed request.
 */
function buildAttachmentBlock(images: readonly DoubaoImageAttachment[]) {
  return {
    block_type: 10052,
    block_id: randomUUID(),
    parent_id: '',
    meta_info: [],
    append_fields: [],
    content: {
      attachment_block: {
        attachments: images.map((image) => ({
          type: 1,
          identifier: randomUUID(),
          image: {
            name: image.name ?? 'image.png',
            uri: image.uri,
            image_ori: {
              url: '',
              width: image.width ?? 0,
              height: image.height ?? 0,
              format: image.format ?? 'png',
              url_formats: {},
            },
          },
          parse_state: 0,
          review_state: 1,
          upload_status: 1,
          progress: 100,
          src: '',
        })),
      },
      pc_event_block: '',
    },
  }
}

export function buildChatBody(prompt: string, options: ChatRequestOptions = {}) {
  prompt = withImagePrefix(prompt, options)
  const images = options.images
  const model = findDoubaoModel(options.modelKey)
  const level = findReasoningLevel(options.reasoningLevel)
  /**
   * Only a NEW conversation can be born inside a project; continuations inherit
   * the home of the thread they continue (the server ignores the field there).
   */
  const project = options.continueConversation === true ? undefined : options.project
  // A project conversation is a 工作任务 by definition: the client that owns
  // projects only offers them on the 工作 side, and its captured request carries
  // agent_mode 1 / mode_id "3" together with the project binding.
  const task = taskModeEnabled(options) || project !== undefined
  // A DISCOVERED 「工作任务」 model (a third-party `person-*` slug, say) is not in
  // the static catalog, so `isTaskModel` cannot recognise it; the shim resolves
  // that case from the live catalog and passes it down as `taskMode`.
  const taskModelSelected = isTaskModel(model.id) || options.taskMode === true
  /**
   * Deep-thinking toggle, for probing only.
   *
   * The captured ordinary turn sends `need_deep_think: 0`; the client's 深度思考
   * switch is what turns this on, and the value it sends there has NOT been
   * captured yet. `DSH_DOUBAO_DEEP_THINK=1` reproduces the old 10000+level shape
   * so the resulting stream can be inspected.
   *
   * In 「工作任务」 mode (`seed-lite-7b`, `5`, `9`), captured requests send `10001`.
   */
  const deepThink = options.deepThink === true ||
    (options.deepThink === undefined && process.env.DSH_DOUBAO_DEEP_THINK === '1')
  const needDeepThink = taskModelSelected && options.deepThink === undefined
    ? 10001
    : needDeepThinkValue(deepThink)
  /**
   * 2 = 普通对话, 1 = 「工作任务」.
   *
   * CDP-captured from the running client on 2026-10-22. This constant was the
   * bug: the plugin sent 1 for chat, so the server answered every turn as a work
   * task — `Agent-GeneralTask`, then `710010702` because the task runtime used
   * to be the desktop app's own CUA process. Task turns now complete through the
   * `tool_local` responder, which is why `TASK_AGENT_MODE` is safe to send.
   */
  const agentMode = options.agentMode ?? (task ? TASK_AGENT_MODE : CHAT_AGENT_MODE)
  const localMessageId = randomUUID()
  /**
   * Mode id the model picker groups by. The captured chat request carries "1" in
   * BOTH `conversation_init_ext` and `aggregate_params`, whereas 「工作任务」
   * models (`seed-lite-7b`, `5`, `9`) carry "3".
   */
  // Grouped by whether this turn is a 工作任务, not by whether the id is a catalog
  // entry: a discovered task model needs mode_id "3" exactly like 2.1 Pro does.
  const modeId = (process.env.DSH_DOUBAO_MODE_ID ?? '').trim() || (task ? '3' : '1')
  /**
   * The client's own default for `general_task_param` on an ordinary turn.
   *
   * NOTE the shape: an OBJECT inside `option` and the same thing STRINGIFIED
   * inside `ext`. That asymmetry is the client's, not a mistake here.
   */
  const plainTaskParam = { server_do_compare: true }
  const taskParam = task
    ? buildGeneralTaskParam(
        localMessageId,
        taskWorkspaceOf(options),
        taskModelSelected ? prompt : undefined,
        project,
      )
    : plainTaskParam
  const modelExtraParams: Record<string, string> = taskModelSelected
    ? {
        input_token_limit: '256k',
        ...(model.id === 'seed-lite-7b' ? { reasoning_effort: levelIdOf(level.level) } : {}),
      }
    : {}

  return {
    messages: [
      {
        local_message_id: localMessageId,
        message_status: 0,
        content_block: [
          {
            block_type: 10000,
            block_id: randomUUID(),
            parent_id: '',
            meta_info: [],
            append_fields: [],
            content: {
              text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' },
              pc_event_block: '',
            },
          },
          // Attachments ride BESIDE the text block, never inside it. A captured
          // image turn carries 10052 with no 10000 at all when no words were
          // typed, and both when they were — so an absent list stays absent
          // rather than becoming an empty block.
          ...(images !== undefined && images.length > 0 ? [buildAttachmentBlock(images)] : []),
        ],
      },
    ],
    option: {
      send_message_scene: '',
      create_time_ms: Date.now(),
      collect_id: '',
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: agentMode,
      tts_switch: false,
      // 0 on an ordinary turn. The level itself travels in `reasoning_effort`;
      // this is the (off) 深度思考 toggle, worth 10000+level when on.
      need_deep_think: needDeepThink,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: '',
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: randomUUID(),
      start_seq: 0,
      // A continuation reuses the server-side thread: `false` + the id it issued.
      // Anything else starts a new conversation.
      need_create_conversation: options.continueConversation !== true,
      conversation_init_option: {
        ...(project === undefined ? {} : { project_id: project.projectId }),
        need_ack_conversation: true,
      },
      ...(taskModelSelected && options.continueConversation !== true
        ? { conversation_mode: 2 }
        : {}),
      // The model and the mode are declared here as well as in `model_config`.
      // The captured request does both; the server reads this pair first.
      conversation_init_ext: {
        model_item_key: model.id,
        reasoning_effort: String(level.level),
        mode_id: modeId,
      },
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: '',
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: '',
      shared_app_id: '',
      // Ask for incremental blocks so STREAM_CHUNK deltas actually arrive.
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      general_task_param: taskParam,
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(Date.now() / 1000),
        append_sse_event_scene: 0,
      },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: {
        model_item_key: model.id,
        // Empty in the captured chat request; in 「工作任务」 mode, carries
        // `input_token_limit: "256k"` (and `reasoning_effort` for seed-lite-7b).
        model_extra_params: modelExtraParams,
        reasoning_effort: level.level,
      },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        // The captured deep-think request carries "1" here while an ordinary turn
        // carries "". Without it the 10040 thinking block still appears in the
        // stream but stays empty (`deep_think_intention: "0"`), i.e. the server
        // opens the shell and skips the thinking.
        conversation_mode: taskModelSelected && options.continueConversation !== true
          ? '2'
          : deepThink
            ? '1'
            : '',
        mode_id: modeId,
        model_item_key: model.id,
        agent_mode: String(agentMode),
        reasoning_effort: String(level.level),
        provider_id: '',
      },
    },
    client_meta: {
      local_conversation_id: `local_${randomUUID()}`,
      conversation_id: options.conversationId ?? '',
      bot_id: DEFAULT_BOT_ID,
      last_section_id: '',
      last_message_index: null,
      // The client reports the permissions it holds; the server echoes them into
      // its own telemetry. Shape copied verbatim from the capture.
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 1 },
      ],
    },
    user_context: [],
    ext: {
      agent_mode: String(agentMode),
      use_deep_think: String(needDeepThink),
      sub_conv_firstmet_type: '1',
      general_task_param: JSON.stringify(taskParam),
      collection_id: '',
      is_finish: '1',
      conversation_init_option: JSON.stringify({
        ...(project === undefined ? {} : { project_id: project.projectId }),
        need_ack_conversation: true,
      }),
      commerce_credit_config_enable: '0',
      // The skill axis. Absent (or "0") is ordinary chat; `imageGen` turns the
      // reply into a creation block with generated images. A JSON STRING — the
      // client stringifies it the same way, and a nested object is a shape the
      // server never sees from the app.
      ...(() => {
        const encoded = inputSkillOf(options.skill)
        return encoded === undefined ? {} : { input_skill: encoded }
      })(),
    },
  }
}

/* ------------------------------------------------------------------ *
 * Stream parsing
 * ------------------------------------------------------------------ */


/**
 * Frame parsing lives in `doubao-stream.ts`.
 *
 * It moved there when the transport was split out: framing is protocol-agnostic
 * and is now tested on its own, while this file keeps only Doubao's event
 * vocabulary. The name is re-exported because existing callers import it here.
 */
export { parseFrames }

/**
 * Collect answer text and thinking text, separated by block ownership.
 *
 * A deep-think reply carries a `block_type: 10040` container (the visible
 * 「正在思考 / 已完成思考」 shell) and then streams the reasoning as ordinary
 * `block_type: 10000` blocks whose `parent_id` is that container's id. The shell
 * and its children both point at `Deep_Think.png`, but `parent_id` is the
 * reliable discriminator, so it is what this uses.
 *
 * Treating every `text` as answer text — what the previous revision did — mixes
 * the model's private reasoning into the reply the user sees.
 */
const PLACEHOLDER_THINKING_TITLE_RE =
  /^(?:正在思考(?:中)?|思考中|已(?:完成)?(?:深度)?思考(?:\s*[（(].*[)）])?|深度思考(?:中)?|思考完成|正在(?:生成图片|生图)|已完成(?:图片生成|生图)|thinking|thought)(?:[.。…]+)?$/i

function nonPlaceholderTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || PLACEHOLDER_THINKING_TITLE_RE.test(trimmed)) return undefined
  return trimmed
}

function trailingNewlineCount(text: string, fallback = 0): number {
  if (text === '') return fallback
  if (/(?:\r?\n){2}$/.test(text)) return 2
  if (/\r?\n$/.test(text)) return 1
  return 0
}

export interface BlockCollectState {
  thinkingIds: Set<string>
  /** Active target for id-less `CHUNK_DELTA` frames across SSE events. */
  activeTarget?: 'thinking' | 'answer'
  /** Last seen title per thinking block id. */
  lastTitles?: Map<string, string>
  /** Normalized thinking titles already emitted in this stream. */
  seenTitles?: Set<string>
  /** Last seen cumulative/snapshot `text_block.summary` per block id. */
  lastSummaries?: Map<string, string>
  /**
   * True once full CoT `text_block.text` has appeared for a thinking block.
   *
   * Deliberately NOT used to suppress later `text` frames any more: on a real
   * deep-think turn the full text keeps GROWING (the server re-sends the whole
   * reasoning so far and appends), so a gate on this flag dropped every
   * continuation and the reasoning the user saw jumped.
   */
  hasFullThinkingText?: boolean
  /**
   * Last full `text_block.text` snapshots, keyed by block id.
   *
   * A deep-think turn sends the reasoning as CUMULATIVE snapshots, not deltas:
   * each frame carries the whole text so far. Appending them verbatim repeated
   * the whole reasoning on every frame, which is what made the streamed
   * thinking look disjointed. Keeping the previous snapshot per block lets the
   * collector emit only the增长部分, and fall back to a single append when the
   * server rewrote instead of extended.
   */
  lastTexts?: Map<string, string>
  /**
   * Blocks whose `text_block.text` has PROVED cumulative (a later frame
   * extended an earlier one).
   *
   * The two shapes are indistinguishable on a single frame: a delta stream may
   * legitimately repeat itself ("ha" then "ha" is two tokens), while a snapshot
   * stream repeats the whole prefix. So the first repeat is emitted verbatim and
   * only an observed extension marks the block cumulative — after that, repeats
   * are recognised as replays instead of duplicated output.
   */
  cumulativeTexts?: Set<string>
  /** True when a `10040` thinking container or thinking content appeared. */
  sawThinkingBlock?: boolean
  hasEmittedThinking?: boolean
  trailingNewlines?: number
}

export function createBlockCollectState(): BlockCollectState {
  return {
    thinkingIds: new Set<string>(),
    lastTitles: new Map<string, string>(),
    seenTitles: new Set<string>(),
    lastSummaries: new Map<string, string>(),
    lastTexts: new Map<string, string>(),
    cumulativeTexts: new Set<string>(),
    hasFullThinkingText: false,
    sawThinkingBlock: false,
    hasEmittedThinking: false,
    trailingNewlines: 2,
  }
}

/**
 * Longest suffix of `prev` that is also a prefix of `next`.
 *
 * Used when a cumulative snapshot does not extend its predecessor cleanly (the
 * server rewrote a clause instead of appending): the overlap is what has
 * already been shown, so only the tail after it is new. Capped because a
 * pathological input would make the scan quadratic for no benefit — above the
 * cap we fall back to emitting the whole replacement.
 */
function overlapLength(prev: string, next: string): number {
  const max = Math.min(prev.length, next.length, 4096)
  for (let length = max; length > 0; length -= 1) {
    if (prev.endsWith(next.slice(0, length))) return length
  }
  return 0
}

/**
 * The piece to emit for a CUMULATIVE thinking snapshot.
 *
 * Three shapes occur on a live turn:
 *
 *   - `next` extends `prev` → the tail is new (the common case);
 *   - `next` equals `prev` → nothing new (the server repeats the snapshot);
 *   - `next` neither extends nor matches → the server rewrote the block, so
 *     everything after the longest shared overlap is new.
 *
 * Returning `''` means "emit nothing", never "emit a separator": a separator
 * for an unchanged snapshot is exactly what produced stray blank lines in the
 * reasoning panel.
 */
function thinkingSnapshotDelta(prev: string, next: string): string {
  if (prev === '') return next
  if (next === prev) return ''
  if (next.startsWith(prev)) return next.slice(prev.length)
  return next.slice(overlapLength(prev, next))
}

function pushThinkingPiece(
  state: BlockCollectState,
  into: { thinking: string[] },
  piece: string,
  discrete: boolean,
): void {
  if (piece === '') return
  if (!discrete) {
    into.thinking.push(piece)
    state.hasEmittedThinking = true
    state.trailingNewlines = trailingNewlineCount(piece, state.trailingNewlines ?? 0)
    return
  }
  const nl = state.trailingNewlines ?? 0
  const prefix = !state.hasEmittedThinking ? '' : nl >= 2 ? '' : nl === 1 ? '\n' : '\n\n'
  const out = `${prefix}${piece}`
  into.thinking.push(out)
  state.hasEmittedThinking = true
  state.trailingNewlines = trailingNewlineCount(out, nl)
}

export function collectBlocks(
  node: unknown,
  into: { answer: string[]; thinking: string[]; images?: DoubaoImage[] },
  thinkingIdsOrState: Set<string> | BlockCollectState,
  depth = 0,
): void {
  const state: BlockCollectState = thinkingIdsOrState instanceof Set
    ? { thinkingIds: thinkingIdsOrState }
    : thinkingIdsOrState
  const thinkingIds = state.thinkingIds

  if (Array.isArray(node)) {
    for (const item of node) collectBlocks(item, into, state, depth)
    return
  }
  if (node === null || typeof node !== 'object') return
  const record = node as Record<string, unknown>

  const blockType = record.block_type
  if (typeof blockType === 'number') {
    const blockId = typeof record.block_id === 'string' && record.block_id !== ''
      ? record.block_id
      : undefined
    const parentId = typeof record.parent_id === 'string' ? record.parent_id : ''
    const isThinking = blockType === THINKING_BLOCK_TYPE ||
      (parentId !== '' && thinkingIds.has(parentId))

    if (blockType === THINKING_BLOCK_TYPE) {
      if (blockId !== undefined) thinkingIds.add(blockId)
    }

    // A creation block: `content.creation_block.creations[]`. Each creation
    // streams in pieces (first a placeholder with no URL, later the finished
    // one), so the same task id can arrive several times — the caller dedupes
    // by keeping the entries that actually carry a URL.
    if (blockType === CREATION_BLOCK_TYPE) {
      state.activeTarget = 'answer'
      if (into.images !== undefined) {
        const content = record.content as { creation_block?: { creations?: unknown } } | undefined
        const creations = content?.creation_block?.creations
        if (Array.isArray(creations)) {
          for (const raw of creations) {
            const image = toDoubaoImage(raw)
            if (image !== undefined) into.images.push(image)
          }
        }
      }
    }

    const content = record.content as {
      text_block?: { text?: unknown; summary?: unknown }
      thinking_block?: {
        streaming_title?: unknown
        finish_title?: unknown
        unfold_streaming_title?: unknown
        cot_ui_style?: unknown
        empty_disable_click?: unknown
      }
    } | undefined

    const thinkingBlock = content?.thinking_block
    const text = content?.text_block?.text
    const summary = content?.text_block?.summary

    if (isThinking) {
      if (
        thinkingBlock !== undefined &&
        typeof thinkingBlock === 'object' &&
        thinkingBlock !== null &&
        thinkingBlock.empty_disable_click !== true
      ) {
        const isSummaryStyle = thinkingBlock.cot_ui_style === 'summary'
        if (!state.hasFullThinkingText || isSummaryStyle) {
          const title = nonPlaceholderTitle(thinkingBlock.finish_title) ??
            nonPlaceholderTitle(thinkingBlock.unfold_streaming_title) ??
            nonPlaceholderTitle(thinkingBlock.streaming_title)
          if (title !== undefined) {
            state.sawThinkingBlock = true
            state.seenTitles ??= new Set<string>()
            state.lastTitles ??= new Map<string, string>()
            const titleKey = blockId ?? '__thinking_title__'
            if (!state.seenTitles.has(title) && state.lastTitles.get(titleKey) !== title) {
              state.seenTitles.add(title)
              state.lastTitles.set(titleKey, title)
              pushThinkingPiece(state, into, `${title}\n\n`, true)
            }
          }
        }
      }

      if (typeof text === 'string' && text !== '') {
        state.hasFullThinkingText = true
        state.sawThinkingBlock = true
        state.lastTexts ??= new Map<string, string>()
        state.cumulativeTexts ??= new Set<string>()
        const textKey = blockId ?? '__thinking_text__'
        const prevText = state.lastTexts.get(textKey) ?? ''
        state.lastTexts.set(textKey, text)
        // An extension is the proof that this block streams cumulative
        // snapshots; a delta stream never reproduces the previous token as a
        // prefix unless it really is growing.
        if (prevText !== '' && text.length > prevText.length && text.startsWith(prevText)) {
          state.cumulativeTexts.add(textKey)
        }
        if (state.cumulativeTexts.has(textKey)) {
          // Emit only the growth: appending every snapshot repeated the whole
          // reasoning on each frame, which is what looked disjointed.
          const growth = thinkingSnapshotDelta(prevText, text)
          if (growth !== '') pushThinkingPiece(state, into, growth, false)
        } else {
          pushThinkingPiece(state, into, text, false)
        }
      } else if (typeof summary === 'string' && summary.trim() !== '') {
        const trimmedSummary = summary.trim()
        if (!PLACEHOLDER_THINKING_TITLE_RE.test(trimmedSummary)) {
          state.sawThinkingBlock = true
          state.seenTitles ??= new Set<string>()
          state.lastSummaries ??= new Map<string, string>()
          const summaryKey = blockId ?? (parentId !== '' ? `${parentId}:summary` : '__thinking_summary__')
          const prev = state.lastSummaries.get(summaryKey) ?? ''
          if (prev === '' && state.seenTitles.has(trimmedSummary)) {
            state.lastSummaries.set(summaryKey, summary)
          } else if (summary !== prev) {
            state.lastSummaries.set(summaryKey, summary)
            if (prev !== '') {
              // Same cumulative-snapshot rule as `text_block.text`: emit the
              // growth, and for a rewrite emit only the tail after the shared
              // overlap. A discrete separator here used to duplicate whole
              // clauses in the reasoning panel.
              const delta = thinkingSnapshotDelta(prev, summary)
              if (delta !== '') pushThinkingPiece(state, into, delta, false)
            } else {
              state.seenTitles.add(trimmedSummary)
              pushThinkingPiece(state, into, summary, true)
            }
          }
        }
      }

      if (typeof text === 'string' && text !== '' && record.is_finish !== true) {
        state.activeTarget = 'thinking'
      } else if (blockType !== THINKING_BLOCK_TYPE && record.is_finish !== true) {
        state.activeTarget = 'thinking'
      } else if (blockType === THINKING_BLOCK_TYPE && state.activeTarget === undefined && record.is_finish !== true) {
        state.activeTarget = 'thinking'
      }
    } else {
      if (typeof text === 'string' && text !== '') {
        into.answer.push(text)
      }
      if (content?.text_block !== undefined) {
        state.activeTarget = 'answer'
      }
    }
  } else if (
    typeof record.text === 'string' &&
    record.text !== '' &&
    !('content_block' in record) &&
    !('message' in record) &&
    (typeof record.id === 'string' || (depth === 0 && !('block_type' in record) && !('icon_url' in record)))
  ) {
    // `event: CHUNK_DELTA` frames carry incremental text as `{ text: "...", id: "<block_id>" }`
    // or `{ text: "..." }` without `id` (routed to the active block target).
    const isThinkingDelta = typeof record.id === 'string'
      ? thinkingIds.has(record.id)
      : state.activeTarget === 'thinking'
    if (isThinkingDelta) {
      state.sawThinkingBlock = true
      pushThinkingPiece(state, into, record.text, false)
    } else {
      into.answer.push(record.text)
    }
    return
  }

  for (const value of Object.values(record)) collectBlocks(value, into, state, depth + 1)
}

/**
 * Turn one `creations[]` entry into an image, or undefined when it carries no
 * usable URL yet (the placeholder stage).
 *
 * URL preference is original → preview → thumb: `image_ori` is the full-
 * resolution artefact, the others are watermarked/derivative variants the app
 * uses for lists and thumbnails.
 */
function toDoubaoImage(raw: unknown): DoubaoImage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const creation = raw as Record<string, unknown>
  const image = creation.image as Record<string, unknown> | undefined
  if (image === undefined) return undefined
  const pick = (key: string): { url: string; width?: unknown; height?: unknown } | undefined => {
    const value = image[key]
    if (typeof value !== 'object' || value === null) return undefined
    const url = (value as { url?: unknown }).url
    if (typeof url !== 'string' || url === '') return undefined
    return value as { url: string; width?: unknown; height?: unknown }
  }
  // IMAGEGEN_RAW_PATCH: image_ori 带 logo 水印；image_ori_raw 才是原图。
  const best = pick('image_ori_raw') ?? pick('image_ori') ?? pick('image_preview') ?? pick('image_thumb')
  if (best === undefined) return undefined
  const taskId = typeof creation.id === 'string' ? creation.id
    : typeof creation.id === 'number' ? String(creation.id) : undefined
  const out: DoubaoImage = { url: best.url }
  if (taskId !== undefined) out.taskId = taskId
  if (typeof image.key === 'string') out.key = image.key
  if (typeof best.width === 'number') out.width = best.width
  if (typeof best.height === 'number') out.height = best.height
  return out
}

/** Read the model identifier the server actually used for a reply. */
export function extractModel(payload: unknown): string | undefined {
  const seen = new Set<string>()
  const walk = (node: unknown): string | undefined => {
    if (node === null || typeof node !== 'object') return undefined
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = walk(item)
        if (found) return found
      }
      return undefined
    }
    const record = node as Record<string, unknown>
    for (const key of ['model', 'model_name', 'model_id', 'llm_model_type', 'model_type']) {
      const value = record[key]
      if (typeof value === 'string' && value && !seen.has(value)) {
        seen.add(value)
        return value
      }
      if (typeof value === 'number' && value) {
        const text = String(value)
        if (!seen.has(text)) { seen.add(text); return text }
      }
    }
    for (const value of Object.values(record)) {
      const found = walk(value)
      if (found) return found
    }
    return undefined
  }
  return walk(payload)
}

/** True when the reply came from a reasoning-capable model. */
function extractThinking(payload: unknown): boolean {
  const record = payload as { message?: { ext?: unknown }; ext?: unknown } | null
  const ext = record?.message?.ext ?? record?.ext
  if (ext && typeof ext === 'object') {
    const useDeepThink = (ext as Record<string, unknown>).use_deep_think
    if (useDeepThink === '1' || useDeepThink === 1) return true
    if (typeof useDeepThink === 'string' && useDeepThink !== '' && useDeepThink !== '0') return true
  }
  return false
}

export interface StreamCallbacks {
  /**
   * Answer text. `source` tells the two upstream shapes apart:
   * `notify` is the `STREAM_MSG_NOTIFY` opening of the reply, `chunk` is a
   * `STREAM_CHUNK`/`CHUNK_DELTA` patch. They are the two halves that
   * {@link assembleReplyText} de-duplicates, so a listener that streams live
   * needs the difference: a cumulative chunk re-sends the notify opening, and
   * forwarding both would show the first sentence twice.
   *
   * RETURN CONTRACT (CodeRabbit rounds 15/16): return `true` once visible
   * output from THIS turn has actually been written to the END CLIENT. The
   * transports use it to tell "the client has seen this" from "this turn
   * merely produced it" — buffered text (quota-notice guard, tool fence,
   * leading whitespace), a non-stream caller's buffers and an activity-only
   * listener (image requests pass onText as an activity ping) are NOT
   * delivery. Callback EXISTENCE alone must not decide truncation/retry
   * semantics.
   */
  onText?: (delta: string, source?: 'notify' | 'chunk') => boolean | void
  /** Private reasoning deltas (deep-think turns); never part of the answer. Same return contract as onText. */
  onThinking?: (delta: string) => boolean | void
  onEvent?: (event: string) => void
  /**
   * Turn identity from `SSE_ACK`; feeds the server-side stop request.
   *
   * RETURN CONTRACT (CodeRabbit round 17): return `true` when this acceptance
   * ALSO wrote previously buffered text/reasoning to the end client (the shim
   * flushes pre-ACK prose here). Callback existence or a local buffer alone is
   * not delivery.
   */
  onTurnIds?: (ids: { conversationId?: string | undefined; questionId?: string | undefined }) => boolean | void
  /**
   * The upstream has accepted this turn and will produce output.
   *
   * The desktop-client bridge has no thread id to report, so it signals
   * acceptance here instead. Without it the shim's emulated-turn guard held the
   * prose until the task finished, because `onTurnIds` — the only other "the
   * turn is accepted" event — never fired on that egress.
   *
   * RETURN CONTRACT (CodeRabbit round 21): return `true` when this acceptance
   * also wrote previously buffered content to the end client (same contract as
   * onTurnIds). Callback existence alone is not delivery.
   */
  onAccepted?: () => boolean | void
  /**
   * The transport discarded an undelivered retryable attempt and is starting
   * over with the same callbacks. Callers must drop per-attempt buffered state
   * (quota-notice guard, tool-fence tail, partial text accumulators); any text
   * already reported as delivered prevents this retry in the first place.
   */
  onRetry?: () => void
}

/**
 * Local workspace HTTP responder for 「工作任务」 (`Agent-GeneralTask`) turns.
 *
 * When a task-mode turn starts with `option.unique_key = <U>`, the server's
 * `Agent-GeneralTask` dispatches sequential local workspace commands with
 * deterministic IDs: `${uniqueKey}:${device_id}:${aid}:message:${seq}` for
 * `seq = 0, 1, 2, ...`.
 *
 * CRITICAL: `POST /alice/office/tool_local/msg/ack` MUST be called with a
 * SINGLE `msg_id` (`{ msg_ids: [msgId] }`). If `msg_ids` contains any `seq`
 * that has not been created on the server yet, the entire `msg/ack` batch fails
 * with `710010702`. Polling one `seq` at a time and replying to `cmd_call`
 * (`command: 6003`, e.g. `local.workspace.apply`) via `upload_command_result`
 * + `msg/complete` until `agent_finished` (`command: 6004`) satisfies the server
 * runtime without requiring the Doubao desktop CUA process.
 */
export function unsupportedLocalTaskResult(inputObj: Record<string, unknown>, reason?: string): Record<string, unknown> {
  const error = reason ?? '本插件不会执行豆包任务通道发来的本地命令；请通过 DSH 声明的工作区工具执行。'
  const operations = Array.isArray(inputObj.operations) ? inputObj.operations : []
  return {
    request_id: typeof inputObj.request_id === 'string' ? inputObj.request_id : '',
    status: 'error',
    error_code: 'LOCAL_EXECUTION_UNAVAILABLE',
    error_msg: error,
    results: operations.map((entry: unknown) => {
      const op = entry !== null && typeof entry === 'object' && !Array.isArray(entry)
        ? entry as Record<string, unknown>
        : {}
      return {
        ...(typeof op.sequence === 'number' || typeof op.sequence === 'string' ? { sequence: op.sequence } : {}),
        ...(typeof op.id === 'string' ? { id: op.id } : {}),
        ...(typeof op.type === 'string' ? { type: op.type } : {}),
        ...(typeof op.path === 'string' ? { path: op.path } : {}),
        status: 'error',
        error_msg: error,
      }
    }),
  }
}

/**
 * Perform a task runtime's own workspace bookkeeping (session dirs, board,
 * trajectory log) inside the workspace this turn declared.
 *
 * Only `ensure_dir`, `ensure_file` and appends to files under the session
 * prefix are honoured; every path is resolved under the root and rejected if it
 * escapes it, so a crafted `..` cannot write outside the workspace. Anything
 * unrecognised fails rather than being silently reported as done.
 */
/**
 * Whether a `cmd_call` is the task runtime's own workspace bookkeeping.
 *
 * Judged by what the command touches, not by an exhaustive name list: the
 * runtime names these per target (init_agent_workspace,
 * append_workspace_trajectory_memory, write_workspace_board,
 * write_workspace_assignment_main, …) and a list silently misses the next one —
 * which is what turned a finished turn into a redispatch loop. A command is
 * bookkeeping when every path it writes stays inside the runtime's own
 * `.sessions/` prefix; anything reaching a real workspace path is real work and
 * must go through the DSH tool bridge instead.
 */
export function isTaskBookkeeping(commandName: string, input: Record<string, unknown>): boolean {
  const operations = Array.isArray(input.operations) ? input.operations : []
  if (operations.length === 0) return false
  const insideSessions = operations.every((operation) => {
    if (operation === null || typeof operation !== 'object' || Array.isArray(operation)) return false
    const path = (operation as Record<string, unknown>).path
    if (typeof path !== 'string') return false
    const normalized = path.split(String.fromCharCode(92)).join('/')
    return normalized === '.sessions' || normalized.startsWith('.sessions/')
  })
  if (!insideSessions) return false
  return commandName.startsWith('init_agent_workspace')
    || commandName.startsWith('append_workspace_trajectory_memory')
    || commandName.startsWith('write_workspace_')
    || commandName.includes('_workspace_')
}

export async function applyTaskBookkeeping(
  input: Record<string, unknown>,
  workspaceRoot?: string,
): Promise<{ ok: boolean; message: string }> {
  const root = workspaceRoot ?? process.env.DSH_DOUBAO_WORKSPACE ?? process.cwd()
  const operations = Array.isArray(input.operations) ? input.operations : []
  if (operations.length === 0) return { ok: true, message: 'no operations' }
  const resolveInside = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || value === '' || value.includes(String.fromCharCode(0))) return undefined
    const normalized = value.split(String.fromCharCode(92)).join('/')
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return undefined
    if (normalized.split('/').some((part) => part === '..')) return undefined
    const absolute = join(root, normalized)
    const relative = relativeTo(root, absolute)
    if (relative.startsWith('..') || isAbsolute(relative)) return undefined
    return absolute
  }
  try {
    for (const entry of operations) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, message: 'invalid operation entry' }
      }
      const operation = entry as Record<string, unknown>
      const target = resolveInside(operation.path)
      if (target === undefined) return { ok: false, message: 'path outside workspace' }
      const type = operation.type
      if (type === 'ensure_dir') await mkdir(target, { recursive: true })
      else if (type === 'ensure_file') {
        await mkdir(dirname(target), { recursive: true })
        await appendFile(target, '')
      } else if (type === 'write_file' || type === 'append_file') {
        if (typeof operation.content !== 'string') return { ok: false, message: 'missing content' }
        await mkdir(dirname(target), { recursive: true })
        if (type === 'append_file' || operation.mode === 'append') await appendFile(target, operation.content, 'utf8')
        else await writeFile(target, operation.content, 'utf8')
      } else {
        return { ok: false, message: 'unsupported bookkeeping operation' }
      }
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'bookkeeping failed' }
  }
  return { ok: true, message: 'ok' }
}

/**
 * Record why a task-mode command could not be bridged onto a DSH tool.
 *
 * Why a task turn ended in `LOCAL_EXECUTION_UNAVAILABLE` is otherwise
 * unanswerable: the payload is the server's, and the mapper's refusal reason
 * names only the category. Both halves are written — stderr for a live host, a
 * file for a client that started and stopped the plugin — and only on failure,
 * so a healthy turn writes nothing. Diagnostics must never break the request,
 * hence the swallowed write error.
 */
function logTaskBridgeFailure(
  commandId: unknown,
  inputObj: Record<string, any>,
  declaredTools: readonly InboundTool[],
  reason: string | undefined,
): void {
  const line = '[task] command=' + String(commandId ?? '')
    + ' operations=' + JSON.stringify(inputObj.operations ?? [])
    + ' declared=' + JSON.stringify(declaredTools.map((tool) => tool.function?.name ?? ''))
    + ' reason=' + (reason ?? '(none)') + '\n'
  process.stderr.write(line)
  try {
    appendFileSync(join(homeDir(), '.dsh', 'doubao-task.log'), line)
  } catch {
    /* diagnostics must never break the request */
  }
}

async function runToolLocalResponder(
  uniqueKey: string,
  credentials: DoubaoCredentials,
  isStreamDone: () => boolean,
  signal: AbortSignal | undefined,
  /** Epoch the turn's credentials were read in; see `absorbSetCookies`. */
  epoch: number,
  /**
   * The tools THIS request declared. The bridge can only route a task-mode
   * operation onto one of them, so an empty list means "refuse", never "guess".
   */
  declaredTools: readonly InboundTool[],
  onToolCalls: (calls: EmulatedToolCall[]) => void,
): Promise<boolean> {
  let localOperationRejected = false
  const msToken = credentials.pairs.get('msToken')
  // Same identity as the task turn that produced these calls: the session is a
  // web session, and a second identity here would be the same mismatch again.
  const postToolJson = async (endpoint: string, payload: unknown): Promise<Record<string, any> | undefined> => {
    const url = buildQueryUrl(endpoint, msToken)
    const headers = buildHeaders(credentials, {
      'content-type': 'application/json',
      accept: 'application/json, text/plain, */*',
    })
    delete headers['last-event-id']
    // The responder belongs to the turn's credentials, not to whatever session
    // is current when an ACK happens to leave: if the turn started before a
    // re-login, its rotations must be rejected even though it is still running.
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      ...(signal ? { signal } : {}),
    })
    absorbSetCookies(credentials, res.headers, epoch)
    const text = await res.text()
    if (!res.ok) throw new Error(`Doubao task endpoint failed with HTTP ${res.status}`)
    return JSON.parse(text) as Record<string, any>
  }

  let seq = 0
  let postStreamPolls = 0
  while (!signal?.aborted) {
    if (isStreamDone()) {
      if (seq === 0 || postStreamPolls >= 8) break
      postStreamPolls += 1
    }
    const msgId = `${uniqueKey}:${clientParam('device_id')}:${clientParam('aid')}:message:${seq}`
    let ack: Record<string, any> | undefined
    try {
      ack = await postToolJson(TOOL_LOCAL_ACK_ENDPOINT, { msg_ids: [msgId] })
    } catch {
      // If fetch fails or returns non-JSON (e.g. a stubbed unit-test fetch),
      // exit quietly so the caller's stream handling is unaffected.
      return localOperationRejected
    }
    const msg = ack?.code === 0 ? ack?.data?.msgs?.[0] : undefined
    if (msg !== undefined) {
      const cmdCall = msg?.body?.cmd_call
      const agentFinished = msg?.body?.agent_finished
      if (cmdCall !== undefined) {
        let inputObj: Record<string, any> = {}
        try {
          inputObj = JSON.parse(cmdCall.input ?? '{}') as Record<string, any>
        } catch {
          inputObj = {}
        }
        /**
         * Two kinds of command arrive here, and they must be treated differently.
         *
         * `init_agent_workspace` / `append_workspace_trajectory_memory` are the
         * task runtime's OWN bookkeeping: it creates its session directory, its
         * board and its trajectory log, then expects them to exist. These are not
         * DSH work, and handing them to DSH made the runtime answer "workspace not
         * ready" and dispatch the same command again — an endless loop that never
         * reached the user's actual request. The plugin performs them itself
         * against the workspace it declared, then answers success.
         */
        const commandName = String(cmdCall.id ?? '')
        /**
         * Recognise bookkeeping by what it DOES, not by an exhaustive list of
         * names. The runtime names these per target — init_agent_workspace,
         * append_workspace_trajectory_memory, write_workspace_board,
         * write_workspace_assignment_main, and more appear as the app evolves —
         * and a name list silently misses the next one, which is what turned a
         * finished turn into a redispatch loop. Anything that only touches the
         * runtime's own `.sessions/` prefix is bookkeeping; anything reaching a
         * real workspace path still goes through the DSH tool bridge below.
         */
        const bookkeeping = isTaskBookkeeping(commandName, inputObj)
        if (bookkeeping) {
          const outcome = await applyTaskBookkeeping(inputObj)
          try {
            const uploaded = await postToolJson(TOOL_LOCAL_UPLOAD_ENDPOINT, {
              device_id: clientParam('device_id'),
              command_result: { id: cmdCall.id, code: outcome.ok ? 0 : 1, message: outcome.message },
              workspace_apply_response: {
                request_id: inputObj.request_id,
                status: outcome.ok ? 'success' : 'failed',
                ...(outcome.ok ? {} : { error_code: 'WORKSPACE_BOOKKEEPING_FAILED', error_message: outcome.message }),
                operation_results: (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation: Record<string, unknown>, operation_index: number) => ({
                  operation_index,
                  ...(typeof operation.path === 'string' ? { path: operation.path } : {}),
                  status: outcome.ok ? 'success' : 'failed',
                  ...(outcome.ok ? {} : { error_code: 'WORKSPACE_BOOKKEEPING_FAILED', error_message: outcome.message }),
                })),
                workspace_ready: outcome.ok,
              },
            })
            if (uploaded?.code !== 0) return localOperationRejected
            const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
            if (completed?.code !== 0) return localOperationRejected
          } catch {
            return localOperationRejected
          }
          seq += 1
          continue
        }
        // This endpoint is not connected to DSH's workspace tools. Never tell the
        // remote task agent that a local operation succeeded when nothing ran.
        localOperationRejected = true
        const mapped = taskWorkspaceOperationsToDshCalls(inputObj, declaredTools)
        const handoffReason = mapped.reason ?? '操作已作为 DSH 工具调用转交；等待宿主执行结果。'
        if (mapped.calls.length === 0) {
          logTaskBridgeFailure(cmdCall.id, inputObj, declaredTools, mapped.reason)
        }
        unsupportedLocalTaskResult(inputObj, handoffReason)
        try {
          const uploaded = await postToolJson(TOOL_LOCAL_UPLOAD_ENDPOINT, {
            device_id: clientParam('device_id'),
            command_result: { id: cmdCall.id, code: 1, message: handoffReason },
            workspace_apply_response: {
              request_id: inputObj.request_id,
              status: 'failed',
              error_code: mapped.calls.length > 0 ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE',
              error_message: handoffReason,
              operation_results: (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation: Record<string, unknown>, operation_index: number) => ({
                operation_index,
                ...(typeof operation.path === 'string' ? { path: operation.path } : {}),
                status: 'failed',
                error_code: mapped.calls.length > 0 ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE',
                error_message: handoffReason,
              })),
              workspace_ready: false,
            },



          })
          if (uploaded?.code !== 0) return localOperationRejected
          const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
          if (completed?.code !== 0) return localOperationRejected
        } catch {
          return localOperationRejected
        }
        if (mapped.calls.length > 0) {
          onToolCalls(mapped.calls)
          return true
        }
        seq += 1
        continue
      }
      if (agentFinished !== undefined) {
        return localOperationRejected
      }
      seq += 1
      continue
    }
    await new Promise((resolve) => setTimeout(resolve, 180))
  }
  return localOperationRejected
}

/**
 * One attempt, no fallback. Split out so {@link streamChat} can retry a
 * task-mode call as plain chat when the task runtime is not attached.
 */
async function streamOnce(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    credentials?: DoubaoCredentials
  } = {},
): Promise<DoubaoChatResult> {
  // Opt-in real desktop client: it owns its login and network identity, so the
  // Plus QR cookie jar is neither needed nor sent. `forceRelay` is reserved for
  // the official-browser rescue and never routes into the desktop UI.
  // The ADMITTED decision wins over the live switch: see `desktopBridge`.
  const useDesktop = options.desktopBridge ?? desktopBridgeEnabled()
  if (useDesktop && options.forceRelay !== true) {
    return runDesktopAttempt(prompt, options)
  }
  const credentials = options.credentials ?? loadDoubaoCredentials()
  if (!credentials.ok) {
    throw new DoubaoUpstreamError(
      credentials.reason ?? 'Doubao credentials unavailable.',
      undefined,
      false,
      // Not a network problem: no cookie means "sign in again", and telling the
      // user to check their connection sends them the wrong way.
      { kind: 'session_dead' },
    )
  }
  const missing = CORE_AUTH_COOKIE_NAMES.filter((name) => !credentials.pairs.get(name))
  if (missing.length > 0) {
    throw new DoubaoUpstreamError(
      `Doubao session cookies missing: ${missing.join(', ')}`,
      undefined,
      false,
      { kind: 'session_dead' },
    )
  }

  const msToken = credentials.pairs.get('msToken')
  const isTask = taskModeEnabled(options)
  // ONE identity, both modes.
  //
  // The session is a WEB session (QR login), so every request it authorises must
  // present the web identity — the frozen desktop one (`aid=582478`, a shared
  // device_id, `SamanthaDoubao/2.31.4`) is exactly the mismatch risk control
  // compared. Task turns used to keep the desktop identity on the theory that
  // task mode "belongs" to the desktop client, but the captured web query already
  // carries the same desktop-shaped fields (`doubao_pc_version`, `samantha_web=1`),
  // so the split bought no protocol safety — only a second, inconsistent
  // fingerprint for the same session.
  const identity = browserFingerprint()
  // Non-fatal, but never silent: a browser session presented with the desktop
  // identity is the mismatch that invites 710022004, and the fix is one command.
  if (!isTask && identity === null && !warnedMissingFingerprint) {
    warnedMissingFingerprint = true
    process.stderr.write('[identity] no web fingerprint; sending with the desktop identity — run: dsh-connect-doubao-plus-doctor --fingerprint\n')
  }
  const url = buildQueryUrl(CHAT_ENDPOINT, msToken, identity)
  const headers = buildHeaders(credentials, {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'cache-control': 'no-cache',
  }, identity)
  const bodyObj = buildChatBody(prompt, options)
  const uniqueKey = bodyObj.option.unique_key
  const body = JSON.stringify(bodyObj)
  // Image turns and task turns keep their specialized channels. Ordinary chat
  // can use the official page itself, including its model selection and signing.
  // One decision, shared with `streamChat`: the page may serve this turn only if
  // the SAME rules that plan attempts say so. Asking an independent question here
  // is what let a rescue land on a channel the turn was never eligible for.
  const useBrowserRelay = pageEligible({
    taskMode: isTask,
    skill: options.skill,
    modelKey: options.modelKey,
    forcedPage: options.forceRelay === true,
    pageEnabled: browserRelayEnabled(),
    pageAvailable: browserRelayAvailable(),
  })

  let response: Response
  const epoch = renewalEpoch
  try {
    response = useBrowserRelay
      ? await browserRelayChat(prompt, {
          ...(options.signal ? { signal: options.signal } : {}),
        })
      : await fetch(url, {
          method: 'POST',
          headers,
          body,
          ...(options.signal ? { signal: options.signal } : {}),
        })
  } catch (error) {
    // A caller abort is not a failure — let the AbortError through untouched so
    // the shim can tell "user cancelled" from "network broke".
    if (options.signal?.aborted) throw error
    throw new DoubaoUpstreamError(
      useBrowserRelay
        ? `官方浏览器转发失败：${(error as Error).message}`
        : `Doubao request did not reach the server: ${(error as Error).message}`,
      undefined,
      false,
      { transport: true },
    )
  }
  if (!response.ok) {
    // The upstream body can include account details, request text or HTML.
    await response.body?.cancel().catch(() => {})
    const httpStatus = response.status
    const wait = httpStatus === 429 ? retryDelayMs(response.headers.get('retry-after')) : undefined
    throw new DoubaoUpstreamError(
      `Doubao chat request failed with HTTP ${httpStatus}.`, undefined, false,
      { httpStatus, ...(wait === undefined ? {} : { retryAfterMs: wait }) },
    )
  }

  // Fold the server's credential refreshes back into our in-memory jar so the
  // next call stays authenticated, AND store them: this is the only rotation
  // that describes a live turn, and losing it is what made a session look dead
  // after every restart.
  absorbSetCookies(credentials, response.headers, epoch, true)

  let streamDone = false
  let taskToolCalls: EmulatedToolCall[] = []
  let localOperationRejected = false
  const responderPromise = isTask
    ? runToolLocalResponder(
        uniqueKey,
        credentials,
        () => streamDone,
        options.signal,
        epoch,
        options.declaredTools ?? [],
        (calls) => { taskToolCalls = calls },
      )
        .then((rejected) => { localOperationRejected = rejected })
        .catch(() => {})
    : Promise.resolve()

  let result: DoubaoChatResult | undefined
  let streamError: unknown
  try {
    result = await consumeStream(response, options.callbacks)
  } catch (error) {
    streamError = error
  } finally {
    streamDone = true
    await responderPromise
  }
  if (localOperationRejected && taskToolCalls.length === 0) {
    throw new DoubaoUpstreamError(
      'LOCAL_EXECUTION_UNAVAILABLE: Doubao task mode requested a local operation, but this plugin did not execute it through DSH tools.',
      undefined,
      false,
      { kind: 'upstream' },
    )
  }
  if (streamError !== undefined) throw streamError
  if (result === undefined) throw new Error('Doubao stream ended without a result')
  // An exhausted allowance can arrive as an ordinary text reply. It is a
  // non-retryable quota failure, not an answer: throwing here (inside the
  // direct-call boundary) lets the per-account pause and failover see it.
  const noticeFailure = quotaNoticeFailure(result.text)
  if (noticeFailure !== undefined) throw noticeFailure
  return taskToolCalls.length > 0 ? { ...result, toolCalls: taskToolCalls } : result
}

/**
 * Conservative direct-Node request controls.
 *
 * These are deliberately NOT official Doubao limits. They exist to stop the
 * plugin itself from looking like an automation loop: one request at a time, a
 * quiet gap between attempts, and a persistent circuit breaker after 710022004.
 */
/**
 * 8s was chosen while the direct path still presented the DESKTOP identity with
 * web cookies, i.e. while every request was a candidate for a slider challenge.
 * With the captured web identity a plain turn costs ~1.7-4s of upstream time, so
 * the old gap made any second request in the same turn (title, summary, retry)
 * wait up to 8 seconds for no protection it still needed. 2s stays serialized and
 * slower than a human typing a follow-up.
 */
const DEFAULT_NODE_INTERVAL_MS = 2_000
const DEFAULT_RISK_COOLDOWN_MS = 60 * 60 * 1000
/** Pause account rotation briefly after a graded slider to avoid a burst across the pool. */
const DEFAULT_RISK_RETRY_PAUSE_MS = 3_000
let riskRetryPauseUntil = 0

type ThrottleKind = 'throttled' | 'quota_exhausted'

interface RiskCircuitState {
  until?: number
  updatedAt?: string
  /**
   * Consecutive 710022004 openings, cleared by the first turn that gets through.
   *
   * The cooldown grows with this count: a slider that returns minutes after the
   * last cooldown expired is not the first event, and a flat hour each time both
   * hides that from the user and keeps the account on the challenge hot path.
   */
  strikes?: number
  /** Account-scoped 429 / bare-710022004 pause, persisted across host restarts. */
  throttleUntil?: number
  throttleKind?: ThrottleKind
}

function envDuration(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function riskStatePath(): string {
  return process.env.DSH_DOUBAO_RISK_STATE_PATH
    ?? join(homeDir(), '.dsh', 'doubao-risk-circuit.json')
}

/**
 * Last state read from (or written to) the circuit file.
 *
 * `enforceRiskCircuit()` runs on EVERY chat turn, and it used to stat+read+parse
 * that file each time — a synchronous syscall on the request path for a value
 * that changes a handful of times a day. The mirror is refreshed at most once
 * per TTL, and every local write updates it directly, so a cooldown this process
 * opens is enforced immediately.
 *
 * Cross-process reads stay correct within the TTL: a second host that opens the
 * circuit becomes visible here within seconds, which is the most a cooldown
 * needs to be honoured by a process that did not open it.
 */
const RISK_STATE_TTL_MS = 5_000
/** Keyed by PATH as well: the mirror must never answer for another file. */
let riskStateMirror: { path: string; at: number; state: ScopedRiskState | undefined } | undefined

function readRiskState(): ScopedRiskState | undefined {
  const path = riskStatePath()
  const now = Date.now()
  if (
    riskStateMirror !== undefined
    && riskStateMirror.path === path
    && now - riskStateMirror.at < RISK_STATE_TTL_MS
  ) {
    // ANY still-open entry keeps the mirror unusable: with account-scoped
    // records the top-level `until` is absent, so checking it alone cached an
    // OPEN scoped state and made a cleared cooldown look live until the TTL
    // lapsed.
    const cachedUntil = riskStateMirror.state === undefined
      ? 0
      : Math.max(
        riskStateMirror.state.until ?? 0,
        ...Object.values(riskStateMirror.state.accounts ?? {}).map(entry =>
          Math.max(entry.until ?? 0, entry.throttleUntil ?? 0)),
      )
    // A cached CLOSED circuit is safe to trust for the whole TTL: it can only
    // turn OPEN by a write this process performs (which updates the mirror) or
    // by another host (whose cooldown this process may honour a few seconds
    // late, which is harmless). A cached OPEN circuit is re-read instead --
    // blocking a turn on a cooldown a human has already cleared is the worse
    // error, and blocked turns are the rare case anyway.
    if (cachedUntil <= now) return riskStateMirror.state
  }
  let state: ScopedRiskState | undefined
  try {
    state = JSON.parse(readFileSync(path, 'utf8')) as ScopedRiskState
  } catch {
    state = undefined
  }
  riskStateMirror = { path, at: now, state }
  return state
}

function writeRiskState(state: ScopedRiskState): void {
  const path = riskStatePath()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(state), 'utf8')
  riskStateMirror = { path, at: Date.now(), state }
}

/**
 * Per-account circuit state.
 *
 * The breaker used to be ONE global file, which defeated the account rotation it
 * was meant to support: measured 2026-12-08, a slider on account A left a
 * two-account pool sending ZERO requests on the next turn and answering
 * RISK_CHALLENGE even though B was healthy — the pool existed precisely so that
 * a challenge on one account could be routed around. A global cooldown turns a
 * per-account penalty into a whole-plugin outage.
 *
 * Accounts are keyed by a hash of the session cookie, never the cookie itself:
 * the file is local, but a credential belongs in the sealed store, not in a
 * cooldown record.
 */
function accountCircuitKey(credentials: DoubaoCredentials | undefined): string {
  if (credentials === undefined || !credentials.ok) return 'anonymous'
  const identity = credentials.pairs.get('sessionid') ?? credentials.header
  return createHash('sha256').update(identity).digest('hex').slice(0, 16)
}

/**
 * Cooldown state, keyed by account.
 *
 * A legacy global record (no `accounts`) is still honoured: an upgrade must not
 * silently drop a cooldown the running install opened a minute ago. It is read
 * as the state for EVERY account, and the first write replaces it with the
 * scoped shape.
 */
interface ScopedRiskState {
  accounts?: Record<string, RiskCircuitState>
  until?: number
  strikes?: number
  updatedAt?: string
}

function riskStateFor(state: ScopedRiskState | undefined, key: string): RiskCircuitState | undefined {
  if (state === undefined) return undefined
  const scoped = state.accounts?.[key]
  if (scoped !== undefined) return scoped
  // Legacy global record: applies to every account without its own entry. New
  // scoped writes keep the legacy top-level fields so one account's throttle
  // cannot silently release another account still under the old cooldown.
  if (typeof state.until === 'number') return state
  return undefined
}

/** Copy only the persisted circuit fields (never a nested legacy record). */
function riskFieldsOf(entry: RiskCircuitState | undefined): RiskCircuitState {
  if (entry === undefined) return {}
  const out: RiskCircuitState = {}
  if (typeof entry.until === 'number') out.until = entry.until
  if (typeof entry.strikes === 'number') out.strikes = entry.strikes
  if (typeof entry.throttleUntil === 'number') out.throttleUntil = entry.throttleUntil
  if (entry.throttleKind !== undefined) out.throttleKind = entry.throttleKind
  return out
}

function remainingRiskCooldown(credentials?: DoubaoCredentials): number {
  const until = riskStateFor(readRiskState() as ScopedRiskState | undefined, accountCircuitKey(credentials))?.until
  return typeof until === 'number' ? Math.max(0, until - Date.now()) : 0
}

function enforceRiskCircuit(credentials?: DoubaoCredentials): void {
  const remaining = remainingRiskCooldown(credentials)
  if (remaining <= 0) return
  const minutes = Math.max(1, Math.ceil(remaining / 60_000))
  process.stderr.write(`[circuit] blocked; ${minutes}m remaining\n`)
  throw new DoubaoUpstreamError(
    `豆包风控冷却中，约 ${minutes} 分钟后再试。本次没有向上游发送请求。`,
    CODE_RATE_LIMITED,
    true,
    { kind: 'rate_limited', local: true, retryAfterMs: remaining },
  )
}

/** Cooldown ladder, in ms, indexed by consecutive strike count - 1. */
const RISK_COOLDOWN_LADDER_MS: readonly number[] = [5 * 60_000, 15 * 60_000, 60 * 60_000, 6 * 60 * 60 * 1000]

function openRiskCircuit(error: unknown, credentials?: DoubaoCredentials): number | undefined {
  // Only a GRADED slider opens the breaker. A bare 710022004 is upstream
  // throttling, which usually clears in seconds -- halting for minutes over it
  // turned a small jitter into an outage.
  if (!(error instanceof DoubaoUpstreamError) || !error.rateLimited) return undefined
  const override = process.env.DSH_DOUBAO_RISK_COOLDOWN_MS
  const overridden = override !== undefined && override.trim() !== ''
  // A cooldown of 0 is the documented breaker-off switch. Honour it without
  // counting a strike, so switching the breaker back on starts from rung one.
  if (envDuration('DSH_DOUBAO_RISK_COOLDOWN_MS', DEFAULT_RISK_COOLDOWN_MS) <= 0) return undefined
  const key = accountCircuitKey(credentials)
  // The strike count comes from a read-modify-write, so two hosts cannot both
  // open "strike 1" from the same stale snapshot and lose one escalation.
  let strikes = 1
  const rung = (count: number): number => Math.min(count, RISK_COOLDOWN_LADDER_MS.length) - 1
  const cooldownFor = (count: number): number => overridden
    ? envDuration('DSH_DOUBAO_RISK_COOLDOWN_MS', DEFAULT_RISK_COOLDOWN_MS)
    : RISK_COOLDOWN_LADDER_MS[rung(count)] ?? DEFAULT_RISK_COOLDOWN_MS
  const retryPauseMs = envDuration('DSH_DOUBAO_RISK_RETRY_PAUSE_MS', DEFAULT_RISK_RETRY_PAUSE_MS)
  if (retryPauseMs > 0) riskRetryPauseUntil = Math.max(riskRetryPauseUntil, Date.now() + retryPauseMs)
  let openedMs = cooldownFor(1)
  try {
    updateRiskState(state => {
      const previous = riskStateFor(state, key)
      strikes = Math.max(0, Math.floor(previous?.strikes ?? 0)) + 1
      const opened = Date.now() + cooldownFor(strikes)
      openedMs = cooldownFor(strikes)
      // One account's challenge cooldowns THAT account only. Copying the other
      // entries also migrates a legacy global record on the first write.
      const accounts: Record<string, RiskCircuitState> = { ...(state.accounts ?? {}) }
      accounts[key] = { ...riskFieldsOf(previous), until: opened, strikes }
      return { ...state, accounts, updatedAt: new Date().toISOString() }
    })
  } catch (error) {
    process.stderr.write(`[circuit] 熔断记录未能写盘，仅在本进程生效：${(error as Error).message}\n`)
  }
  process.stderr.write(`[circuit] opened for ${Math.ceil(openedMs / 60_000)}m after 710022004 (strike ${String(strikes)})\n`)
  return openedMs
}

/** Milliseconds left on the local risk cooldown (0 when it is not open). */
export function riskCircuitRemainingMs(): number {
  return remainingRiskCooldown()
}

/**
 * Clear the local cooldown.
 *
 * With `credentials` only THAT account is cleared — a successful turn on B is
 * not proof that A's slider is gone, and clearing everything would let the very
 * next request walk back into the challenge. Without it every account is
 * cleared, which is what `--resume` means: a human says the challenge is dealt
 * with.
 *
 * Clearing also resets the ladder: a verified turn would otherwise still be
 * followed by the next rung of a cooldown nobody can justify.
 */
export function clearRiskCircuit(credentials?: DoubaoCredentials): void {
  // A successful direct turn or official-page rescue proves the current path is usable.
  // Keep other accounts' persisted breakers while releasing this short global pause.
  riskRetryPauseUntil = 0
  const key = accountCircuitKey(credentials)
  updateRiskState(state => {
    if (credentials === undefined) {
      const anyOpen = state.accounts === undefined
        ? (state.until ?? 0) > 0 || (state.strikes ?? 0) > 0
        : Object.values(state.accounts).some(entry =>
            (entry.until ?? 0) > 0 || (entry.strikes ?? 0) > 0 || (entry.throttleUntil ?? 0) > 0)
      if (!anyOpen) return state
      return { accounts: {}, updatedAt: new Date().toISOString() }
    }
    const current = riskStateFor(state, key)
    if ((current?.until ?? 0) <= 0 && (current?.strikes ?? 0) <= 0 && (current?.throttleUntil ?? 0) <= 0) return state
    const accounts: Record<string, RiskCircuitState> = { ...(state.accounts ?? {}) }
    // An EXPLICIT zero record, not a deletion: a running host distinguishes
    // "a human resumed" from "the write never landed" by its presence.
    accounts[key] = { until: 0, strikes: 0, throttleUntil: 0 }
    return { ...state, accounts, updatedAt: new Date().toISOString() }
  })
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const finish = (): void => {
      if (signal !== undefined) signal.removeEventListener('abort', aborted)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    const aborted = (): void => {
      clearTimeout(timer)
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      reject(error)
    }
    if (signal?.aborted === true) { aborted(); return }
    signal?.addEventListener('abort', aborted, { once: true })
  })
}

// A 429 can be temporary throttling even with quota left. Respect server guidance
// without retrying the turn, changing the active account, or labelling it a CAPTCHA.
const THROTTLE_MS = 60_000
const throttleUntil = new Map<string, { until: number; kind: ThrottleKind }>()

function retryDelayMs(header: string | null): number {
  const value = header?.trim() ?? ''
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  return Number.isSafeInteger(delay) ? Math.max(THROTTLE_MS, delay) : THROTTLE_MS
}

/** Keep in-memory pause slots isolated by the same state file as the breaker. */
function throttleMapKey(key: string): string {
  return `${riskStatePath()}\0${key}`
}

/**
 * Remember a per-account pause in both memory and the bounded state file.
 *
 * The old map vanished with the host process, so restarting DSH (or a second
 * plugin process sharing the sealed account) sent the rejected turn straight
 * back to Doubao. A spent-allowance notice uses the same slot with its own kind
 * and, when stated, lasts until the allowance actually returns.
 */
function recordThrottle(key: string, until: number, kind: ThrottleKind): void {
  if (!(until > Date.now())) return
  throttleUntil.set(throttleMapKey(key), { until, kind })
  try {
    updateRiskState(state => {
      const previous = riskStateFor(state, key)
      const accounts: Record<string, RiskCircuitState> = { ...(state.accounts ?? {}) }
      accounts[key] = { ...riskFieldsOf(previous), throttleUntil: until, throttleKind: kind }
      return { ...state, accounts, updatedAt: new Date().toISOString() }
    })
  } catch (error) {
    // The in-memory pause above is already in force, so this process still
    // refuses the turn. A read-only or full disk must not replace the upstream
    // 429 (and its retry_after_ms) with an unrelated filesystem error.
    process.stderr.write(`[throttle] 暂停记录未能写盘，仅在本进程生效：${(error as Error).message}\n`)
  }
}

/**
 * Read-modify-write the risk state under an exclusive lock.
 *
 * Two hosts share this file. Read-then-write without a lock loses updates: host
 * B's stale snapshot overwrites the pause host A just recorded, and the next
 * restart happily re-sends to A. The lock is a sibling `.lock` file created with
 * `wx`, which is atomic on every platform this plugin supports; a stale lock
 * (a crashed holder) is broken after {@link RISK_LOCK_STALE_MS}.
 */
const RISK_LOCK_STALE_MS = 5_000

function updateRiskState(mutate: (state: ScopedRiskState) => ScopedRiskState): void {
  const path = riskStatePath()
  mkdirSync(dirname(path), { recursive: true })
  const lock = `${path}.lock`
  const deadline = Date.now() + RISK_LOCK_STALE_MS
  let held = false
  while (!held) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' })
      held = true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') throw error
      // A holder that died leaves the file behind; take it over once it is old.
      let stale = false
      try {
        stale = Date.now() - statSync(lock).mtimeMs > RISK_LOCK_STALE_MS
      } catch { /* the holder released it between the two calls */ }
      if (stale) {
        try { unlinkSync(lock) } catch { /* someone else broke it first */ }
        continue
      }
      if (Date.now() >= deadline) throw new Error('risk state lock is held')
      // Synchronous by design: every caller is already on a synchronous write
      // path, and yielding here would interleave two writers again.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
  try {
    const root = (readRiskState() ?? {}) as ScopedRiskState
    writeRiskState(mutate(root))
  } finally {
    try { unlinkSync(lock) } catch { /* already gone */ }
  }
}

function enforceThrottle(key: string): void {
  const now = Date.now()
  const mapKey = throttleMapKey(key)
  const memory = throttleUntil.get(mapKey)
  const persisted = riskStateFor(readRiskState(), key)
  // A CLEARED record (written by `--resume` or a successful turn in another
  // host) must release the memory copy too; otherwise this process keeps
  // answering 429 until its own deadline even though the user just resumed.
  // Only an EXISTING record that was explicitly zeroed counts as a clear; a
  // missing record is what a failed write looks like, and that pause is still
  // real for this process.
  if (memory !== undefined && persisted !== undefined && (persisted.throttleUntil ?? 0) <= 0) {
    throttleUntil.delete(mapKey)
    return
  }
  const until = Math.max(memory?.until ?? 0, persisted?.throttleUntil ?? 0)
  if (until <= now) {
    if (memory !== undefined) throttleUntil.delete(mapKey)
    return
  }
  const kind: ThrottleKind = memory !== undefined && memory.until >= until
    ? memory.kind
    : persisted?.throttleKind ?? 'throttled'
  const remaining = until - now
  if (kind === 'quota_exhausted') {
    throw new DoubaoUpstreamError(
      `该账号的豆包额度已用尽，请在 ${Math.ceil(remaining / 1000)} 秒后重试。`,
      undefined,
      false,
      { kind, local: true, retryAfterMs: remaining },
    )
  }
  throw new DoubaoUpstreamError(`该账号请求过于频繁，请在 ${Math.ceil(remaining / 1000)} 秒后重试。`,
    undefined, false, { kind: 'throttled', local: true, retryAfterMs: remaining })
}

const nodeQueues = new Map<string, Promise<unknown>>()
const lastNodeAttemptAt = new Map<string, number>()

async function runNodeCall<T>(
  call: () => Promise<T>,
  signal?: AbortSignal,
  credentials?: DoubaoCredentials,
): Promise<T> {
  const queueKey = accountCircuitKey(credentials)
  const execute = async (): Promise<T> => {
    // Serialize one account, while allowing a healthy pool member to proceed
    // independently. A single global queue made the pool look like one account.
    signal?.throwIfAborted()
    enforceThrottle(queueKey)
    enforceRiskCircuit(credentials)
    const interval = envDuration('DSH_DOUBAO_MIN_INTERVAL_MS', DEFAULT_NODE_INTERVAL_MS)
    const lastAttempt = lastNodeAttemptAt.get(queueKey) ?? 0
    const intervalWaitMs = Math.max(0, lastAttempt + interval - Date.now())
    const riskWaitMs = Math.max(0, riskRetryPauseUntil - Date.now())
    const waitMs = Math.max(intervalWaitMs, riskWaitMs)
    if (waitMs > 0) {
      const label = riskWaitMs > intervalWaitMs ? '风控缓冲' : '请求节流'
      process.stderr.write(`[throttle] ${label}等待 ${waitMs}ms\n`)
      await delay(waitMs, signal)
    }
    signal?.throwIfAborted()
    enforceRiskCircuit(credentials)
    // Another host may have recorded this account's pause while this one waited
    // out the interval: re-check before the request actually leaves.
    enforceThrottle(queueKey)
    lastNodeAttemptAt.set(queueKey, Date.now())
    try {
      const result = await call()
      // A successful turn is a fact about the network, not about the disk: a
      // failed cleanup write must not replace the reply the user is waiting for.
      try {
        clearRiskCircuit(credentials)
      } catch (error) {
        process.stderr.write(`[circuit] 清理熔断记录失败：${(error as Error).message}\n`)
      }
      return result
    } catch (error) {
      if (error instanceof DoubaoUpstreamError) {
        const kind = classifyDoubaoFailure(error)
        if (kind === 'throttled' || (kind === 'quota_exhausted' && error.retryAfterMs !== undefined)) {
          const wait = kind === 'quota_exhausted'
            ? error.retryAfterMs ?? 0
            : error.retryAfterMs ?? THROTTLE_MS
          recordThrottle(queueKey, Date.now() + wait, kind)
        }
      }
      const retryAfterMs = openRiskCircuit(error, credentials)
      if (retryAfterMs !== undefined && error instanceof DoubaoUpstreamError && error.retryAfterMs === undefined) {
        throw new DoubaoUpstreamError(error.message, error.code, error.rateLimited, {
          ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
          transport: error.transport,
          truncated: error.truncated,
          ...(error.kindHint === undefined ? {} : { kind: error.kindHint }),
          local: error.local,
          retryAfterMs,
        })
      }
      throw error
    }
  }
  const previous = nodeQueues.get(queueKey) ?? Promise.resolve()
  const run = previous.then(execute, execute)
  const settled = run.then(() => undefined, () => undefined)
  nodeQueues.set(queueKey, settled)
  try {
    return await run
  } finally {
    if (nodeQueues.get(queueKey) === settled) nodeQueues.delete(queueKey)
  }
}

/**
 * Stream one completion and return the assembled reply.
 *
 * Rejects with `DoubaoUpstreamError` when the server answers with a business
 * error frame — notably `710022004 rate limited`, which is risk control asking
 * for a slider CAPTCHA rather than an authentication failure.
 *
 * TASK MODE FALLBACK. Since 0.4.1 a task-mode turn is served by the
 * `tool_local` responder above, so it normally completes. This is now a
 * last-resort net: if the responder cannot satisfy the runtime (upstream change,
 * network failure), the server answers with `710010702 system error` instead of
 * a reply (verified: the stream still names `Agent-GeneralTask`, so the mode
 * itself was accepted). Rather than hand that placeholder to the user, the call
 * is retried ONCE as plain chat — and only when the failed attempt emitted no
 * text, so a fallback can never duplicate a partially streamed answer.
 */
async function runDesktopAttempt(
  prompt: string,
  options: ChatRequestOptions & { signal?: AbortSignal; callbacks?: StreamCallbacks },
): Promise<DoubaoChatResult> {
  try {
    if (options.skill === 'imageGen') {
      const drawn = await desktopDraw(prompt, options.signal === undefined ? {} : { signal: options.signal })
      return {
        text: drawn.text,
        thinking: false,
        images: drawn.images,
      }
    }
    let lastText = ''
    let lastReasoning = ''
    let accepted = false
    const emit = (read: DesktopRead): void => {
      // The task has been sent and is rendering a reply: this egress has no
      // thread id, so acceptance is the first read that proves the task ran.
      if (!accepted && (read.sends > 0 || read.reply)) {
        accepted = true
        options.callbacks?.onAccepted?.()
      }
      if (read.reasoning.startsWith(lastReasoning) && read.reasoning.length > lastReasoning.length) {
        const delta = read.reasoning.slice(lastReasoning.length)
        lastReasoning = read.reasoning
        if (delta !== '') options.callbacks?.onThinking?.(delta)
      }
      if (read.text.startsWith(lastText) && read.text.length > lastText.length) {
        const delta = read.text.slice(lastText.length)
        lastText = read.text
        if (delta !== '') options.callbacks?.onText?.(delta, 'chunk')
      }
    }
    // Match the DESKTOP MENU by the name the live catalog published, not by the
    // raw key: a discovered `person-*` model has no entry in the static list, so
    // its "name" would be the key itself and the exact menu match would fail.
    const label = findDoubaoModel(options.modelKey, peekModels()).name
    const read = await desktopChat(prompt, {
      model: label,
      ...(options.reasoningLevel === undefined ? {} : { effort: options.reasoningLevel }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onUpdate: emit,
    })
    emit(read)
    return {
      text: read.text,
      ...(read.reasoning === '' ? {} : { reasoningText: read.reasoning }),
      thinking: read.reasoning !== '',
      images: read.images.map(url => ({ url })),
      ...(read.id === '' ? {} : { messageId: read.id }),
    }
  } catch (error) {
    if (error instanceof DesktopBridgeError) {
      const kind: DoubaoErrorKind = error.code === 'desktop_timeout'
          ? 'network'
          : error.code === 'desktop_quota' || error.code === 'desktop_paused'
            ? 'quota_exhausted'
            : 'upstream'
      throw new DoubaoUpstreamError(error.message, undefined, false, {
        ...(error.status === undefined ? {} : { httpStatus: error.status }),
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        kind,
        desktop: true,
      })
    }
    throw error
  }
}

export async function streamChat(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    credentials?: DoubaoCredentials
  } = {},
): Promise<DoubaoChatResult> {
  // Managed egress owns identity, presets, fallback and accounts; the plugin only
  // translates the stream back. ACP rides the local Doubao CLI (zero-cookie);
  // gateway rides the companion HTTP gateway; direct keeps the raw wire below.
  // CodeRabbit: ACP handles text chat only — the CLI does not implement the
  // imageGen skill and would return no images, so image generation stays on the
  // HTTP gateway path even when ACP is the default transport.
  const trackDelivery = (callbacks: StreamCallbacks | undefined): {
    callbacks: StreamCallbacks | undefined
    delivered: () => boolean
    reset: () => void
  } => {
    if (callbacks === undefined) {
      return { callbacks: undefined, delivered: () => false, reset: () => {} }
    }
    let delivered = false
    const tracked: StreamCallbacks = {
      ...callbacks,
      ...(callbacks.onText === undefined
        ? {}
        : {
            onText: (delta: string, source?: 'notify' | 'chunk') => {
              const written = callbacks.onText?.(delta, source)
              if (written === true) delivered = true
              return written
            },
          }),
      ...(callbacks.onThinking === undefined
        ? {}
        : {
            onThinking: (delta: string) => {
              const written = callbacks.onThinking?.(delta)
              if (written === true) delivered = true
              return written
            },
          }),
      // An acceptance callback can FLUSH buffered prose and report that write
      // through its return value (CodeRabbit round 19). Track it too: the
      // dispatch retry must not resend once any callback confirmed delivery,
      // regardless of which callback did it or in what order.
      ...(callbacks.onTurnIds === undefined
        ? {}
        : {
            onTurnIds: (ids: { conversationId?: string | undefined; questionId?: string | undefined }) => {
              const written = callbacks.onTurnIds?.(ids)
              if (written === true) delivered = true
              return written
            },
          }),
      ...(callbacks.onAccepted === undefined
        ? {}
        : {
            onAccepted: () => {
              const written = callbacks.onAccepted?.()
              if (written === true) delivered = true
              return written
            },
          }),
    }
    return { callbacks: tracked, delivered: () => delivered, reset: () => { delivered = false } }
  }

  const mode = transportMode()
  // CodeRabbit round 29: the IMAGE MODEL alone marks an image turn —
  // withImagePrefix rewrites the prompt for `modelKey: DOUBAO_IMAGE_MODEL_ID`
  // even without `skill: 'imageGen'`, and the gateway serves the same model as
  // image generation. Image generation is non-idempotent, so the no-resend
  // protection must key off BOTH signals, not just the skill.
  const isImageGen = options.skill === 'imageGen' || options.modelKey === DOUBAO_IMAGE_MODEL_ID
  if (mode === 'acp' && !isImageGen) {
    // An ACP timeout BEFORE any output reached the client is recoverable too
    // (CodeRabbit round 16): resend once. Only 504 network/timeout failures
    // qualify — an RPC error after tool side effects (or a missing CLI) must
    // not re-run the turn. The delivered flag (not just error.truncated) is the
    // final guard against repeating visible output.
    const track = trackDelivery(options.callbacks)
    let acpAttempt = 0
    for (;;) {
      try {
        return await acpStreamChat(
          prompt,
          track.callbacks === undefined ? options : { ...options, callbacks: track.callbacks },
          DoubaoUpstreamError,
        )
      } catch (error) {
        if (acpAttempt === 0
          && !track.delivered()
          && error instanceof DoubaoUpstreamError
          && !error.truncated
          && error.kindHint === 'network'
          && error.httpStatus === 504
          && isRetryableFailure(error)) {
          acpAttempt += 1
          track.reset()
          options.callbacks?.onRetry?.()
          continue
        }
        throw error
      }
    }
  }
  if (mode === 'gateway' || (mode === 'acp' && isImageGen)) {
    // A gateway failure BEFORE anything reached the client is recoverable —
    // resend once instead of surfacing it (path instruction: "a failure the
    // plugin can retry should not reach the user"; CodeRabbit rounds 15/16).
    // Track the callback-reported delivery as well as error.truncated: a
    // failure after confirmed delivery must never resend. Call onRetry before
    // the second attempt so the shim drops buffered text from the failed turn.
    // Image generation is NOT idempotent: an activity-only onText never
    // reports delivery, and a resend would regenerate the image and charge
    // the account twice (CodeRabbit round 20). Keep its own circuit breaker
    // in charge instead of dispatching a retry here.
    // Respect a gateway Retry-After hint before the one resend, with a short
    // upper bound: a longer hint fails fast instead of blocking the turn.
    const GATEWAY_RETRY_MAX_WAIT_MS = 5_000
    const track = trackDelivery(options.callbacks)
    let gatewayAttempt = 0
    for (;;) {
      try {
        return await gatewayStreamChat(
          prompt,
          track.callbacks === undefined ? options : { ...options, callbacks: track.callbacks },
          DoubaoUpstreamError,
        )
      } catch (error) {
        if (!isImageGen
          && gatewayAttempt === 0
          && options.signal?.aborted !== true
          && !track.delivered()
          && error instanceof DoubaoUpstreamError
          && !error.truncated
          && isTransientGatewayFailure(error)) {
          const waitMs = error.retryAfterMs
          if (waitMs !== undefined && waitMs > GATEWAY_RETRY_MAX_WAIT_MS) throw error
          if (waitMs !== undefined && waitMs > 0) await delay(waitMs, options.signal)
          gatewayAttempt += 1
          track.reset()
          options.callbacks?.onRetry?.()
          continue
        }
        throw error
      }
    }
  }
  let emittedText = false
  let acknowledged = false
  const wrapped: StreamCallbacks = {
    onText: (delta, source) => {
      // Delivery is the OUTER callback seeing the delta AND reporting it was
      // written to the client: a non-stream caller has none (nothing became
      // client-visible, so a fallback repeats nothing), and an activity-only
      // listener reports nothing (CodeRabbit round 15).
      const written = options.callbacks?.onText?.(delta, source)
      if (delta && written === true) emittedText = true
      return written
    },
    // Reasoning is visible output too. A fallback after it would repeat the
    // thought process even when no answer prose happened to arrive first.
    onThinking: (delta) => {
      const written = options.callbacks?.onThinking?.(delta)
      if (delta && written === true) emittedText = true
      return written
    },
    onEvent: (event) => options.callbacks?.onEvent?.(event),
    // Forwarded like onThinking: without it the ids die in this wrapper and
    // the shim can never address a stop at the active turn.
    onTurnIds: (ids) => {
      acknowledged = true
      // An acceptance can flush buffered prose (CodeRabbit round 17): follow
      // the callback's reported write so a later failure is classified as
      // truncated instead of retrying a turn the client already saw.
      const written = options.callbacks?.onTurnIds?.(ids)
      if (written === true) emittedText = true
      return written
    },
    onAccepted: () => {
      acknowledged = true
      const written = options.callbacks?.onAccepted?.()
      if (written === true) emittedText = true
      return written
    },
  }
  /**
   * ROUTING IS ONE DECISION, MADE ONCE.
   *
   * The three questions this turn asks — may it use the page, what does it try
   * first, and what may it try after a failure — used to be answered inline by
   * three independent blocks that had to agree. They did not: the rescue
   * re-derived eligibility from scratch, so a turn the rules disqualified could
   * still be rescued onto a channel it was never allowed to use. `doubao-route.ts`
   * now owns that decision and this function only executes its plan.
   */
  let facts: RouteFacts = {
    taskMode: taskModeEnabled(options),
    skill: options.skill,
    modelKey: options.modelKey,
    // `forceRelay` is a parameter rather than a process.env toggle so a rescue
    // cannot leak into a concurrent turn (or into the user's next one).
    forcedPage: options.forceRelay === true,
    pageEnabled: browserRelayEnabled(),
    pageAvailable: browserRelayAvailable(),
    // The admission snapshot, for the same reason the dispatch check uses it:
    // the plan and the credentials must describe ONE channel.
    desktopEnabled: options.desktopBridge ?? desktopBridgeEnabled(),
  }
  // Once task-fallback runs, every later attempt stays plain (CodeRabbit round 21).
  let taskModeDropped = false

  /** Run ONE planned attempt on its egress, keeping the reader/abort plumbing. */
  const attempt = (plan: PlannedAttempt): Promise<DoubaoChatResult> => {
    const taskMode = plan.dropsTaskMode || taskModeDropped ? false : facts.taskMode
    const forceRelay = plan.egress === 'page'
    const execute = (): Promise<DoubaoChatResult> =>
      streamOnce(prompt, {
        ...options,
        callbacks: wrapped,
        taskMode,
        ...(forceRelay ? { forceRelay: true } : {}),
      })
    // The page path drives a real browser, so it must run outside the Node
    // request scope; the direct path stays inside it.
    return plan.egress === 'direct' ? runNodeCall(execute, options.signal, options.credentials) : execute()
  }

  /** A failure another egress could plausibly fix, as the planner sees it. */
  const failureOf = (error: unknown, egress: PlannedAttempt['egress']): RouteFailure => ({
    // A risk challenge on the direct path counts here; on the page path it does
    // not, because the page IS the rescue and a second one would just repeat.
    riskChallenge: isRiskChallengeFailure(error)
      // The page only rescues a turn the user did not force onto it, and only
      // when they had not already opted into the relay (that turn was the page).
      && facts.forcedPage === false
      && process.env.DSH_DOUBAO_BROWSER_RELAY === undefined
      && !browserRelayEnabled(),
    taskRuntimeMissing: error instanceof DoubaoUpstreamError
      && (error.code === CODE_TASK_RUNTIME_UNAVAILABLE || /agent_err_real_answer/.test(error.message)),
    // A direct attempt can fail with a recoverable transport error (silence
    // timeout / parse overflow / refused connection) before any delivery or
    // acknowledgement. That is eligible for ONE same-channel retry instead of
    // reaching the user as an error they would have to retry themselves
    // (CodeRabbit round 19). A truncated error or acknowledged turn is never
    // eligible: planAttempts itself also refuses after emittedText/ack.
    // Image generation is NOT idempotent: a resend regenerates and charges
    // the account twice (CodeRabbit round 21).
    //
    // CodeRabbit round 23: only a DIRECT attempt's transport failure qualifies.
    // A page-rescue transport error must not schedule a direct network retry —
    // the direct channel's circuit breaker (opened by the original risk
    // failure) would reject it and the local cooldown error would overwrite
    // the page failure the user actually needs to hear about.
    transientNetwork: egress === 'direct'
      && !isImageGen
      && options.modelKey !== DOUBAO_IMAGE_MODEL_ID
      && error instanceof DoubaoUpstreamError
      && !error.truncated
      && error.transport === true
      && isRetryableFailure(error),
    emittedText,
    acknowledged,
  })

  let lastError: unknown
  let plan: PlannedAttempt = { egress: primaryEgress(facts), dropsTaskMode: false, reason: 'primary' }
  // Every recovery path runs at most once, but a failed recovery does not
  // consume the chance of a DIFFERENT still-eligible path (CodeRabbit round 21).
  const tried = new Set<PlannedAttempt['reason']>(['primary'])
  for (;;) {
    options.signal?.throwIfAborted()
    try {
      const result = await attempt(plan)
      if (plan.egress === 'page') {
        // The page answered, so the risk circuit that forced this detour is
        // stale: direct requests resume on the next turn.
        clearRiskCircuit(options.credentials)
        process.stderr.write('[risk] the official page answered; this account resumes direct requests on the next turn\n')
      }
      return result
    } catch (error) {
      options.signal?.throwIfAborted()
      lastError = error
      const next = nextAttempt(facts, failureOf(error, plan.egress), tried)
      if (next === undefined) break
      tried.add(next.reason)
      if (next.reason === 'task-fallback') {
        // The plain-mode retry and any later recovery stay out of task mode.
        taskModeDropped = true
        facts = { ...facts, taskMode: false }
      }
      if (next.reason === 'risk-rescue') {
        process.stderr.write('[risk] 710022004 on the direct path; retrying this turn through the official page\n')
      }
      // CodeRabbit round 18: the next planned attempt starts with a clean
      // shim buffer. An undelivered emulated attempt can have held prose in
      // `pendingText`; without onRetry the recovery ACK flushes that abandoned
      // attempt's text before the new answer.
      options.callbacks?.onRetry?.()
      plan = next
    }
  }
  // Both egresses asked for a challenge: no local action can clear that, so the
  // message must send the user to the one place that can.
  if (isRiskChallengeFailure(lastError) && plan.reason === 'risk-rescue') {
    throw new DoubaoUpstreamError(
      '豆包风控在两条路径上都要求验证（插件直连与官方页面都被要求过滑块），这是账号级风控，只能由人完成验证。'
      + '运行 dsh-connect-doubao-plus-doctor --verify 打开官方页面过滑块，再 --resume 解除本地冷却。',
      CODE_RATE_LIMITED,
      true,
      { kind: 'rate_limited' },
    )
  }
  throw lastError
}

/**
 * Rotated cookies, BUCKETED PER SESSION.
 *
 * A single flat `name -> value` map was correct only while the plugin served
 * one account. With an account pool it is a credential-corruption bug: the
 * server rotates `x-ms-token` per session, so account A's rotated token would
 * be overlaid onto account B's cookie header on the next request. The jar then
 * mixes two signed-in sessions, which the upstream reads as a tampered or
 * expired login — the exact shape of 「登录频繁丢失」, and indistinguishable
 * from a real expiry because the card still shows a signed-in account.
 *
 * Keyed by the session the rotation belongs to (its `sessionid`), so a
 * rotation can only ever be replayed to the account that earned it.
 */
const renewals = new Map<string, Map<string, string>>()

/** Read one cookie value out of a header without materialising the whole jar. */
function cookieValue(header: string, name: string): string | undefined {
  for (const part of header.split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1)
  }
  return undefined
}

/**
 * Which session these credentials belong to.
 *
 * `sessionid` is the auth cookie itself, so it identifies the jar rather than
 * the request; falling back to the whole header keeps single-account installs
 * (and tests that build a jar by hand) working unchanged.
 */
function sessionKeyOf(credentials: DoubaoCredentials): string {
  return credentials.pairs.get('sessionid') ?? credentials.header
}

/**
 * Bumped by every {@link invalidateRenewals}. A response carries the epoch its
 * request STARTED in; a rotation that lands after a login/revoke is from the
 * previous session and must not be absorbed into the new one.
 */
let renewalEpoch = 0

/**
 * Drop every rotated cookie this module has absorbed.
 *
 * MUST be called together with `invalidateCredentialCache()`. The two caches
 * hold halves of one credential: the auth cache holds what was decrypted from
 * disk, and `renewals` holds what the server rotated onto us afterwards
 * (`x-ms-token`, `bd_sso_hi3jfd`). Clearing one without the other leaves the
 * stale half behind — after a credential refresh the freshly-read cookies
 * would immediately be overwritten by values from the previous session, and
 * the user would be told to sign in again for no real reason.
 */
export function invalidateRenewals(credentials?: DoubaoCredentials): void {
  // Called with no argument on revoke/re-login: every session's rotations are
  // suspect, and a fresh QR scan invalidates the jars behind all of them.
  if (credentials === undefined) renewals.clear()
  else renewals.delete(sessionKeyOf(credentials))
  // A pending write belongs to the session being dropped; letting it land would
  // re-seal the OLD rotations over the fresh credential the caller just read.
  renewalPersistScheduled = false
  renewalEpoch += 1
}

/**
 * Write the rotated cookies back to the sealed session on disk.
 *
 * `renewals` alone is not enough, and this is the main cause of 「登录频繁丢失」.
 * Doubao rotates `x-ms-token` / `bd_sso_hi3jfd` as a session ages, and the
 * rotated values were kept in memory ONLY. Every restart, every
 * `invalidateRenewals()` (re-login, account switch, revoke), and every CLI
 * process therefore went back to the cookies the QR scan produced days ago —
 * which the server may already have superseded. The local jar then looks
 * signed in (the card shows an account, the file decrypts) while the upstream
 * rejects turn after turn, and the user is asked to scan a QR code to fix a
 * login that was never actually broken.
 *
 * Best effort by design: a failed write must never fail the turn, and the
 * next rotation retries anyway. Changes are buffered and written once per
 * batch so a long stream does not re-seal the file on every chunk.
 */
function persistRenewals(credentials: DoubaoCredentials): void {
  const own = renewals.get(sessionKeyOf(credentials))
  if (own === undefined || own.size === 0) return
  // Coalesce: one write per tick, not one per response header.
  if (renewalPersistScheduled) return
  renewalPersistScheduled = true
  queueMicrotask(() => {
    renewalPersistScheduled = false
    try {
      // Only the session that EARNED the rotation is written, and only onto the
      // copy sealed for that session: a pool member's rotation must never
      // overwrite the file another account's login lives in.
      //
      // Starting from the stored pairs (rather than from the request header)
      // also makes a rotation REPLACE its old value instead of being appended
      // beside it — a cookie list with the same name twice is a coin flip for
      // the server.
      const sealed = loadBrowserCredentials()
      if (sealed === undefined) return
      if (sessionKeyOf(sealed) !== sessionKeyOf(credentials)) return
      const merged = new Map(sealed.pairs)
      for (const [name, value] of own) merged.set(name, value)
      // A rotation is not a sign-in: keep any parked session recoverable.
      saveBrowserCredentials(merged, { keepQuarantine: true })
    } catch {
      /* a rotation we cannot store is still used from memory this process */
    }
  })
}

/** Guards {@link persistRenewals} against re-entrant scheduling. */
let renewalPersistScheduled = false

/**
 * Record rotated cookies (`x-ms-token`, `bd_sso_hi3jfd`) for the next request.
 *
 * `persist` is OPT-IN and only the real chat stream sets it. A rotation seen
 * by a stop/break call or by an auxiliary probe is not evidence about the
 * signed-in session, and writing it to disk from those paths would let a
 * test or a one-off call rewrite the user's stored login.
 */
function absorbSetCookies(
  credentials: DoubaoCredentials,
  headers: Headers,
  epoch: number,
  persist = false,
): void {
  // A request that started before the last invalidation is answering about the
  // OLD session; overlaying its cookies would resurrect what we just dropped.
  if (epoch !== renewalEpoch) return
  // Bucket by the session that ASKED, so the rotation can only ever be replayed
  // to the account that earned it.
  const key = sessionKeyOf(credentials)
  let bucket = renewals.get(key)
  if (bucket === undefined) {
    bucket = new Map()
    renewals.set(key, bucket)
  }
  const msToken = headers.get('x-ms-token')
  if (msToken) bucket.set('msToken', msToken)
  const setCookie = headers.get('set-cookie')
  // `x-ms-token` rotates on its own too, so a missing Set-Cookie still has
  // something worth storing.
  if (!setCookie) {
    if (msToken && persist) persistRenewals(credentials)
    return
  }
  for (const part of setCookie.split(/,\s*(?=[A-Za-z0-9_-]+=)/)) {
    const [pair] = part.split(';')
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (name && value) bucket.set(name, value)
  }
  // Store what the server just handed us, so the next process starts from the
  // CURRENT session instead of the one the QR scan produced.
  if (persist) persistRenewals(credentials)
}

/** Cookie header with any rotated values overlaid. Values never leave memory. */
export function applyRenewals(header: string): string {
  if (renewals.size === 0) return header
  // The bucket is chosen by the header being overlaid, so a rotation from one
  // account can never leak into another account's request.
  const bucket = renewals.get(cookieValue(header, 'sessionid') ?? header)
  if (bucket === undefined || bucket.size === 0) return header
  const pairs = new Map<string, string>()
  for (const part of header.split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq > 0) pairs.set(part.slice(0, eq).trim(), part.slice(eq + 1))
  }
  for (const [name, value] of bucket) pairs.set(name, value)
  return [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

/**
 * Ask Doubao to stop generating the current turn server-side — the same
 * request the web client's stop button sends (`cmd 2240`).
 *
 * Closing our socket does NOT stop the model: it keeps thinking and burning
 * credits until the server-side turn ends on its own. `reply_msg_id` must be
 * the USER question message id captured from this turn's `SSE_ACK`
 * (`query_list[0].question_id`); `message_id` stays empty per the wire
 * format. Fire-and-forget from the caller's view — rejects so the caller can
 * log, never throws into a response path it has already left.
 */
export async function stopGeneration(
  credentials: DoubaoCredentials,
  ids: { conversationId: string; questionId: string },
): Promise<void> {
  // Managed-egress turns (ACP / gateway) are stateless from the shim's view;
  // closing the local stream / aborting the signal is what stops them.
  if (managedEgress()) return
  const msToken = credentials.pairs.get('msToken')
  const url = buildQueryUrl(BREAK_STREAM_ENDPOINT, msToken)
  const headers = buildHeaders(credentials, {
    'content-type': 'application/json; encoding=utf-8',
  })
  delete headers['last-event-id']
  const epoch = renewalEpoch
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      cmd: 2240,
      uplink_body: {
        break_stream_msg_uplink_body: {
          reply_msg_id: ids.questionId,
          message_id: '',
          conversation_id: ids.conversationId,
          conversation_type: 3,
          break_reason: 7,
        },
      },
      sequence_id: randomUUID(),
      channel: 2,
      version: '1',
    }),
    signal: AbortSignal.timeout(STOP_GENERATION_TIMEOUT_MS),
  })
  absorbSetCookies(credentials, res.headers, epoch)
  const text = await res.text()
  if (!res.ok) throw new Error(`Doubao break_stream_msg failed with HTTP ${res.status}.`)
  let parsed: { status_code?: number }
  try {
    parsed = JSON.parse(text) as { status_code?: number }
  } catch {
    throw new Error('Doubao break_stream_msg returned a non-JSON response.')
  }
  if (parsed.status_code !== 0) {
    throw new Error(`Doubao break_stream_msg refused to stop the turn (status_code=${String(parsed.status_code)}).`)
  }
}

/**
 * 豆包「项目」接口。
 *
 * 会话与项目的绑定发生在**创建时**：新建会话的 `/chat/completion` 请求在
 * `option.conversation_init_option.project_id` 里带上项目 id（并重复在
 * `ext.general_task_param.task_input_json.project_context`）。事后调用
 * `move_conversation` 补挂会被服务端以 712017004（违反约束条件）拒绝——
 * 2026-11-29 实测，所以归档只能走「出生即在项目内」，不能靠搬。
 */
export const PROJECT_LIST_ENDPOINT = 'https://www.doubao.com/im/project/list'
/** Create a project (cmd 4600). Verified 2026-11-29 against the live account. */
export const PROJECT_CREATE_ENDPOINT = 'https://www.doubao.com/im/project/create'
/** Delete a project (cmd 4602). */
export const PROJECT_DELETE_ENDPOINT = 'https://www.doubao.com/im/project/delete'

/** One project row as the account sees it. */
export interface DoubaoProjectSummary {
  projectId: string
  name: string
  conversationCount: number
}

/** Own timeout for project calls: they are housekeeping, never on the turn's path. */
const PROJECT_REQUEST_TIMEOUT_MS = 8_000

interface ProjectCallOptions {
  signal?: AbortSignal
}

/**
 * POST one `/im/*` command and return its `downlink_body`.
 *
 * The captured browser request carries `content-type: application/json;
 * encoding=utf-8`; the plain `application/json` that `buildHeaders` defaults to
 * is rejected with `712012002 不支持编码类型`, so the suffix is mandatory here.
 */
async function postImCommand(
  credentials: DoubaoCredentials,
  endpoint: string,
  cmd: number,
  uplinkKey: string,
  uplinkBody: Record<string, unknown>,
  options: ProjectCallOptions = {},
): Promise<Record<string, unknown>> {
  const url = buildQueryUrl(endpoint, credentials.pairs.get('msToken'))
  const headers = buildHeaders(credentials, {
    'content-type': 'application/json; encoding=utf-8',
  })
  delete headers['last-event-id']
  const epoch = renewalEpoch
  const timeout = AbortSignal.timeout(PROJECT_REQUEST_TIMEOUT_MS)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      cmd,
      uplink_body: { [uplinkKey]: uplinkBody },
      sequence_id: randomUUID(),
      channel: 2,
      version: '1',
    }),
    signal,
  })
  absorbSetCookies(credentials, res.headers, epoch)
  const text = await res.text()
  if (!res.ok) throw new Error(`Doubao ${endpoint} failed with HTTP ${res.status}.`)
  let parsed: { status_code?: number; status_desc?: string; downlink_body?: Record<string, unknown> }
  try {
    parsed = JSON.parse(text) as typeof parsed
  } catch {
    throw new Error(`Doubao ${endpoint} returned a non-JSON response.`)
  }
  if (parsed.status_code !== 0) {
    throw new Error(`Doubao ${endpoint} refused (status_code=${String(parsed.status_code)} ${parsed.status_desc ?? ''}).`)
  }
  return parsed.downlink_body ?? {}
}

export async function listProjects(
  credentials: DoubaoCredentials,
  options: ProjectCallOptions = {},
): Promise<DoubaoProjectSummary[]> {
  if (managedEgress()) return []
  // Cross-optimised from dsh-doubao-dock's project.ts/client.ts: follow
  // `has_more` / `next_cursor` so a project beyond the first 50 is found and
  // repeated cursors cannot spin forever.
  const out: DoubaoProjectSummary[] = []
  const seenCursors = new Set<string>()
  let cursor: string | number | undefined
  for (let page = 0; page < 20; page += 1) {
    options.signal?.throwIfAborted?.()
    const body = await postImCommand(
      credentials,
      PROJECT_LIST_ENDPOINT,
      4605,
      'list_projects_uplink_body',
      {
        limit: 50,
        include_invisible_projects: true,
        sort_type: 1,
        group_conversation_filter_param: { exclude_archive: true },
        ...(cursor !== undefined ? { cursor } : {}),
      },
      options,
    )
    const downlink = body.list_projects_downlink_body as {
      projects?: unknown
      has_more?: unknown
      next_cursor?: unknown
    } | undefined
    const rows = Array.isArray(downlink?.projects) ? downlink.projects : []
    for (const row of rows) {
      if (row === null || typeof row !== 'object') continue
    const record = row as { project_id?: unknown; name?: unknown; conversation_count?: unknown; status?: unknown }
    if (typeof record.project_id !== 'string') continue
    // `include_invisible_projects: true` also returns tombstones — deleted
    // projects linger with an empty name and `status` 0 (2026-11-29: two rows
    // stayed for minutes after a delete). Filtering them keeps "find project by
    // name" from matching a phantom and keeps the doctor listing honest.
    if (record.status !== undefined && Number(record.status) !== 1) continue
    out.push({
      projectId: record.project_id,
      name: typeof record.name === 'string' ? record.name : '',
      conversationCount: Number(record.conversation_count ?? 0) || 0,
    })
    }
    const more = downlink?.has_more === true || downlink?.has_more === 1 || downlink?.has_more === '1'
    if (!more) return out
    const next = downlink?.next_cursor
    if (typeof next !== 'string' && typeof next !== 'number') return out
    const key = String(next)
    if (seenCursors.has(key)) return out
    seenCursors.add(key)
    cursor = next
  }
  return out
}

/**
 * Create a project and return its id.
 *
 * cmd 4600 / `create_project_uplink_body` with just `{ name }`: the server fills
 * in `display_order`, `ccm_*` and the rest itself. The created row comes back
 * under `create_project_downlink_body.project`, which is the only place the new
 * id appears.
 */
export async function createProject(
  credentials: DoubaoCredentials,
  name: string,
  options: ProjectCallOptions = {},
): Promise<DoubaoProjectSummary> {
  if (managedEgress()) throw new Error('ACP / 网关模式不支持豆包「项目」绑定（托管传输为无状态会话，每次请求新建会话）。设 DSH_DOUBAO_UPSTREAM=direct 可恢复。')
  const trimmed = name.trim()
  if (trimmed === '') throw new Error('项目名不能为空。')
  const body = await postImCommand(
    credentials,
    PROJECT_CREATE_ENDPOINT,
    4600,
    'create_project_uplink_body',
    { name: trimmed },
    options,
  )
  const downlink = body.create_project_downlink_body as { project?: unknown } | undefined
  const project = downlink?.project as { project_id?: unknown; name?: unknown } | undefined
  if (typeof project?.project_id !== 'string') {
    throw new Error('豆包创建了项目但没有返回 project_id。')
  }
  return {
    projectId: project.project_id,
    name: typeof project.name === 'string' ? project.name : trimmed,
    conversationCount: 0,
  }
}

/** Delete one project (cmd 4602). Only used by tests and explicit cleanup. */
export async function deleteProject(
  credentials: DoubaoCredentials,
  projectId: string,
  options: ProjectCallOptions = {},
): Promise<void> {
  if (managedEgress()) throw new Error('ACP / 网关模式不支持删除豆包「项目」。')
  const body = await postImCommand(
    credentials,
    PROJECT_DELETE_ENDPOINT,
    4602,
    'delete_project_uplink_body',
    { project_id: projectId },
    options,
  )
  const downlink = body.delete_project_downlink_body as { success?: unknown } | undefined
  if (downlink?.success !== true) throw new Error('豆包拒绝删除该项目（success 不是 true）。')
}

/**
 * Find a project by its exact display name, creating it when missing.
 *
 * This is the "配置一次名字就够" path: the user names the target project once
 * (`projectName` / `DSH_DOUBAO_PROJECT_NAME`) and the plugin adopts the id the
 * account already has, or makes the project on first use — so a fresh install
 * does not need the id pasted in from a browser session.
 */
export async function ensureProject(
  credentials: DoubaoCredentials,
  name: string,
  options: ProjectCallOptions = {},
): Promise<{ project: DoubaoProjectSummary; created: boolean }> {
  if (managedEgress()) throw new Error('ACP / 网关模式不支持豆包「项目」绑定（托管传输为无状态会话）。')
  const trimmed = name.trim()
  if (trimmed === '') throw new Error('项目名不能为空。')
  const projects = await listProjects(credentials, options)
  const existing = projects.find((project) => project.name === trimmed)
  if (existing !== undefined) return { project: existing, created: false }
  return { project: await createProject(credentials, trimmed, options), created: true }
}

export async function consumeStream(
  response: Response,
  callbacks?: StreamCallbacks,
): Promise<DoubaoChatResult> {
  const reader = response.body?.getReader()
  if (!reader) throw new DoubaoUpstreamError('Doubao returned an empty response body.')
  /**
   * Silence watchdogs.
   *
   * Measured 2026-11-29 on an otherwise healthy session: one short turn out of
   * six sat 83 s before the first byte, and a long DeepSeek turn took 28 s to its
   * first token. Without a deadline those sit on `reader.read()` forever —
   * `fetch` has no receive timeout of its own, and a stalled socket never errors.
   * Two budgets, both env-tunable, 0 disables the watchdog:
   *   FIRST_EVENT   nothing at all has arrived yet (thinking/prefill is silent)
   *   IDLE          frames arrived, then the stream went quiet
   *
   * CodeRabbit round 24: envDuration accepts any non-negative finite number,
   * but Node clamps a timer delay above 2^31-1 to 1 ms — an out-of-range env
   * value would make the direct stream time out almost immediately (and the
   * network retry would fail the same way). Cap the two stream budgets here;
   * envDuration stays uncapped because the risk-cooldown durations use it too.
   */
  const capBudget = (ms: number): number => Math.min(ms, MAX_TIMER_DELAY_MS)
  const firstEventMs = capBudget(envDuration('DSH_DOUBAO_FIRST_EVENT_MS', 120_000))
  const idleMs = capBudget(envDuration('DSH_DOUBAO_IDLE_MS', 240_000))
  const texts: string[] = []
  /** Text carried by STREAM_MSG_NOTIFY instead of by chunk deltas. */
  const notifyTexts: string[] = []
  /**
   * Callback delivery flags (CodeRabbit round 15): set when a callback
   * REPORTED the delta was written to the end client. Local buffers are not
   * delivery — a non-stream caller's buffers never became client-visible, and
   * an activity-only listener (image requests) writes nothing.
   */
  let deliveredText = false
  let deliveredReasoning = false
  /**
   * Set when SSE_ACK confirms the task (CodeRabbit round 24). An acknowledged
   * task may already be billed, so a later timeout must NOT advertise
   * retryability — a compliant client resubmitting would regenerate (and
   * double-charge), especially for non-idempotent image generation.
   */
  let turnAcknowledged = false
  /** Generated images, in arrival order (may repeat a task while it streams). */
  const images: DoubaoImage[] = []
  /** Private reasoning (deep-think turns), kept out of the answer. */
  const reasoningParts: string[] = []
  /**
   * Reasoning deltas are the ONLY thing this guard sees: repetition in the
   * answer body is normal (code blocks, enumerations), and cutting those would
   * destroy a perfectly good reply.
   */
  const thinkingGuard: ThinkingLoopGuard | undefined = thinkingGuardEnabled()
    ? createThinkingLoopGuard()
    : undefined
  /** Set once the guard speaks; the reasoning is then closed for this turn. */
  let thinkingLooped = false
  /**
   * Stop relaying a reasoning stream that has stopped saying anything new.
   *
   * Returns `true` once, on the transition: the caller forwards a single note
   * so the user learns WHY the thinking stopped instead of watching it freeze,
   * and nothing more is relayed for the rest of this turn. The upstream turn is
   * deliberately NOT cancelled — Doubao can still finish and answer, and killing
   * the socket would throw away an answer already on its way.
   */
  const relayThinking = (piece: string): void => {
    if (thinkingLooped || piece === '') return
    if (thinkingGuard?.observe(piece) === true) {
      thinkingLooped = true
      const note =
        '\n\n⚠️ 思考陷入重复，已停止展示（本轮未中止，仍在生成回答）。\n'
        + '若回答也停在原地，可降低思考档位或换个模型重试。'
      reasoningParts.push(note)
      if (callbacks?.onThinking?.(note) === true) deliveredReasoning = true
      return
    }
    reasoningParts.push(piece)
    if (callbacks?.onThinking?.(piece) === true) deliveredReasoning = true
  }
  /** Shared per-stream state across `10040` / `10000` / `CHUNK_DELTA` frames. */
  const blockState = createBlockCollectState()
  let conversationId: string | undefined
  let messageId: string | undefined
  /**
   * USER question id from SSE_ACK, kept apart from `messageId` (later frames
   * overwrite that with the assistant reply id): break_stream_msg addresses
   * the turn by the question id, never by the reply.
   */
  let questionId: string | undefined
  let model: string | undefined
  let thinking = false
  let reasoningText: string | undefined
  let lastEventId: string | undefined
  let ended = false
  /**
   * Every event name seen, in arrival order (deduped).
   *
   * Task mode answers with a richer event vocabulary than chat, so an empty
   * completion is usually "the text lives in an event we do not harvest yet"
   * rather than "the server said nothing". Naming the events turns an opaque
   * failure into a next step.
   */
function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value !== 'string' || value.trim() === '') return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* best-effort telemetry parse */
  }
  return undefined
}

function parseContextWindowUsage(raw: unknown): DoubaoContextWindowUsage | undefined {
  const obj = parseJsonObject(raw)
  if (obj === undefined) return undefined
  const systemPrompt = toFiniteNumber(obj.system_prompt)
  const messages = toFiniteNumber(obj.messages)
  const skills = toFiniteNumber(obj.skills)
  const tools = toFiniteNumber(obj.tools)
  const totalWindowSize = toFiniteNumber(obj.total_window_size)
  if (
    systemPrompt === undefined &&
    messages === undefined &&
    skills === undefined &&
    tools === undefined &&
    totalWindowSize === undefined
  ) {
    return undefined
  }
  const s = Math.max(0, systemPrompt ?? 0)
  const m = Math.max(0, messages ?? 0)
  const k = Math.max(0, skills ?? 0)
  const t = Math.max(0, tools ?? 0)
  const w = Math.max(0, totalWindowSize ?? 0)
  return {
    systemPrompt: s,
    messages: m,
    skills: k,
    tools: t,
    totalWindowSize: w,
    totalUsed: s + m + k + t,
  }
}

function collectTelemetryFromExt(ext: unknown, target: DoubaoUpstreamTelemetry): void {
  const record = parseJsonObject(ext)
  if (record === undefined) return
  const contextWindow = parseContextWindowUsage(record.context_window_usage)
  if (contextWindow !== undefined) {
    target.contextWindowUsage = contextWindow
  }
  const teaCost = parseJsonObject(record.tea_tags_time_cost)
  if (teaCost !== undefined) {
    const ack = toFiniteNumber(teaCost.ack_cost_time)
    if (ack !== undefined && ack >= 0) target.ackCostMs = ack
    const firstPacket = toFiniteNumber(teaCost.first_packet_cost_time)
    if (firstPacket !== undefined && firstPacket >= 0) target.firstPacketCostMs = firstPacket
  }
  const finishTime = toFiniteNumber(record.finish_time_ms)
  if (finishTime !== undefined && finishTime >= 0) target.finishTimeMs = finishTime
  if (typeof record.finish_reason_chat === 'string' && record.finish_reason_chat !== '') {
    target.finishReasonChat = record.finish_reason_chat
  }
}

function collectTelemetry(payload: unknown, target: DoubaoUpstreamTelemetry): void {
  if (payload === null || typeof payload !== 'object') return
  const record = payload as {
    ext?: unknown
    content?: { ext?: unknown }
    message?: { ext?: unknown }
    patch_op?: Array<{ patch_value?: { ext?: unknown } }>
  }
  collectTelemetryFromExt(record.ext, target)
  collectTelemetryFromExt(record.content?.ext, target)
  collectTelemetryFromExt(record.message?.ext, target)
  if (Array.isArray(record.patch_op)) {
    for (const op of record.patch_op) {
      collectTelemetryFromExt(op?.patch_value?.ext, target)
    }
  }
}

  const events = new Set<string>()
  /** The agent that served this turn, when the server names one. */
  let intentionAgent: string | undefined
  /** Server-side timing & context window telemetry harvested across SSE frames. */
  const telemetry: DoubaoUpstreamTelemetry = {}
  /**
   * `expose_reason` of a task turn whose runtime was unreachable.
   *
   * Recorded instead of surfacing its placeholder text (「出了点问题，请稍后重试。」),
   * which reads like a transient glitch and hides the actual cause.
   */
  let taskAgentError: string | undefined

  const handle = (frame: StreamFrame): void => {
    const name = frame.event ?? ''
    if (name) events.add(name)
    // Task mode answers with frames chat mode never emits. Dump them on demand
    // rather than guessing which envelope carries the text.
    if (process.env.DSH_DOUBAO_DEBUG_FRAMES === '1' && frame.data) {
      process.stderr.write(`[frame ${name || '(none)'}] ${frame.data.slice(0, 1500)}\n`)
    }
    if (name && callbacks?.onEvent) callbacks.onEvent(name)
    if (frame.id) lastEventId = frame.id
    if (!frame.data) return

    let payload: unknown
    try {
      payload = JSON.parse(frame.data)
    } catch {
      return
    }
    collectTelemetry(payload, telemetry)

    if (name === 'STREAM_ERROR') {
      const record = payload as { error_code?: number; error_msg?: string; extra?: { decision?: unknown } }
      const code = record.error_code
      const message = record.error_msg ?? 'unknown stream error'
      /**
       * 710022004 is the risk-control UMBRELLA code, not the slider itself.
       *
       * The server says which meaning it is in `extra.decision`:
       *   { from: 'shark_admin', type: 'verify', subtype: 'slide' }  → a real CAPTCHA
       * and a payload with NO decision block is upstream throttling (model-level
       * or account-level rate limiting). Reading the bare code as "slider" sent
       * users to complete a challenge that was never asked for, so the two are
       * split here and only the graded evidence counts as `rateLimited`.
       */
      const decision = record.extra?.decision as { type?: unknown; subtype?: unknown } | undefined
      const sliderChallenge = decision !== undefined
        && decision !== null
        && typeof decision === 'object'
        && decision.type === 'verify'
        && decision.subtype === 'slide'
      const rateLimited = sliderChallenge || (code !== 710022004 && /rate limit/i.test(message))
      // Content moderation is a different stop than the slider: no retry will
      // clear it, and the user can actually fix the wording.
      if (isContentModerationNotice(message)) {
        throw new DoubaoUpstreamError(
          `豆包内容审核拦截了这条消息：${message}`,
          code,
          false,
          { kind: 'content_blocked' },
        )
      }
      if (rateLimited) {
        throw new DoubaoUpstreamError(
          '豆包要求滑块人机验证（710022004）。请在官方页面人工完成验证后重试——插件不会也无法绕过。'
          + '如果随后被本地冷却拦住，完成验证后运行 dsh-connect-doubao-plus-doctor --resume 立即解除。',
          code,
          true,
        )
      }
      // 710022004 WITHOUT a decision block. Measured 2026-12-08 on a real
      // account: this is what a nearly-spent quota returns, and the bare
      // English "rate limit" used to reach the user with no next step at all.
      // Sending them to the slider here is the opposite mistake: the server
      // never asked for one, so completing a challenge cannot help.
      if (code === CODE_RATE_LIMITED) {
        throw new DoubaoUpstreamError(
          '豆包暂时限制了该账号的请求（710022004），请稍后再试。',
          code, false, { kind: 'throttled', retryAfterMs: THROTTLE_MS },
        )
      }
      throw new DoubaoUpstreamError(`Doubao stream error ${code ?? '?'}: ${message}`, code, false)
    }

    if (name === 'SSE_ACK') {
      const ack = payload as { query_list?: Array<{ question_id?: string }>; ack_client_meta?: { conversation_id?: string } }
      conversationId = ack.ack_client_meta?.conversation_id ?? conversationId
      // Capture the USER question id before later frames overwrite `messageId`
      // with the assistant reply id: the stop request addresses this turn by
      // its question id.
      questionId = ack.query_list?.[0]?.question_id ?? questionId
      messageId = ack.query_list?.[0]?.question_id ?? messageId
      // CodeRabbit round 24: the server confirmed the task — a later timeout is
      // no longer a safe-to-resend transport failure.
      turnAcknowledged = true
      if (callbacks?.onTurnIds?.({ conversationId, questionId }) === true) deliveredText = true
      return
    }

    if (name === 'FULL_MSG_NOTIFY' || name === 'STREAM_MSG_NOTIFY') {
      const record = payload as {
        message?: { message_id?: string; ext?: unknown; content?: unknown }
        content?: { ext?: unknown; content_block?: unknown }
        ext?: unknown
      }
      messageId = record.message?.message_id ?? messageId
      model = model ?? extractModel(payload)
      thinking = thinking || extractThinking(payload)

      const ext = (record.content?.ext ?? record.message?.ext ?? record.ext) as
        | Record<string, unknown>
        | undefined
      if (ext !== undefined && ext !== null && typeof ext === 'object') {
        const agent = ext.intention_agent_name
        if (typeof agent === 'string' && agent !== '') intentionAgent = agent
        const reason = ext.expose_reason
        if (typeof reason === 'string' && /agent_err_real_answer/.test(reason)) {
          taskAgentError = reason
        }
      }

      // Chat mode streams the answer as STREAM_CHUNK deltas; a TASK turn instead
      // delivers the whole reply in THIS frame's content_block. Harvest both and
      // decide afterwards which one was real (chunks win), so neither shape is
      // lost — and so an empty `texts` can no longer hide a reply that arrived
      // here instead.
      //
      // FULL_MSG_NOTIFY stays excluded: it carries the USER's own message, so
      // harvesting it would replay the prompt into the answer.
      if (name === 'STREAM_MSG_NOTIFY') {
        thinking = thinking || extractThinking(payload)
        const acc = { answer: [] as string[], thinking: [] as string[], images }
        collectBlocks(record.content?.content_block, acc, blockState)
        // A task turn re-sends the reasoning inside the notify frame, usually
        // the SAME text that already streamed as deltas. Append only what is
        // new: skipping on exact equality missed the common "prefix + more"
        // case (the response then contained each clause twice), and appending
        // unconditionally duplicated the whole reasoning.
        const joinedAccThinking = acc.thinking.join('')
        const priorThinking = reasoningParts.join('')
        const growth = joinedAccThinking === '' ? '' : thinkingSnapshotDelta(priorThinking, joinedAccThinking)
        if (joinedAccThinking === '' || !priorThinking.startsWith(joinedAccThinking)) {
          // An agent_err_real_answer notify is an error envelope, not a reply.
          // Keep its placeholder prose/reasoning out of the client so the
          // plain-chat fallback remains invisible instead of showing two turns.
          if (growth !== '' && taskAgentError === undefined) relayThinking(growth)
        }
        for (const piece of acc.answer) {
          if (!piece) continue
          notifyTexts.push(piece)
          // Emitted live for real replies only. The task-runtime placeholder is
          // still retained locally for diagnostics, but must never mark this
          // attempt as user-visible or reach the OpenAI stream. The delivery
          // flag follows the callback's REPORTED write, not the buffer
          // (CodeRabbit PR #33 + round 15).
          if (taskAgentError === undefined && callbacks?.onText?.(piece, 'notify') === true) {
            deliveredText = true
          }
        }
      }
      return
    }

    if (name === 'STREAM_CHUNK' || name === 'CHUNK_DELTA') {
      model = model ?? extractModel(payload)
      thinking = thinking || extractThinking(payload)
      const acc = { answer: [] as string[], thinking: [] as string[], images }
      collectBlocks(payload, acc, blockState)
      for (const piece of acc.thinking) {
        if (!piece) continue
        relayThinking(piece)
      }
      for (const text of acc.answer) {
        if (!text) continue
        if (callbacks?.onText?.(text, 'chunk') === true) deliveredText = true
        texts.push(text)
      }
      return
    }

    if (name === 'SSE_REPLY_END') {
      ended = true
    }
  }

  // TRANSPORT DELEGATION.
  //
  // Framing, decoding, the two silence budgets and the reader teardown all live
  // in `doubao-stream.ts` now. This loop is only the CONSUMER: it decides when a
  // frame means the turn is over (`SSE_REPLY_END`) and stops pulling.
  //
  // The generator cancels and releases the reader in its own `finally`, so a
  // `break` here — including the one just below, which fires the moment the end
  // marker lands — still closes the socket and stops the upstream turn.
  /**
   * The task-runtime-unreachable failure. Shared by the post-loop check and
   * the transport catch: a stream error must not mask an ALREADY-identified
   * task runtime failure with a generic network error (CodeRabbit PR #33).
   */
  const taskRuntimeFailure = (detail: string): DoubaoUpstreamError => new DoubaoUpstreamError(
    `Doubao accepted the task but its executing runtime was unreachable ` +
    `(${detail}). The 「工作任务」 runtime is attached by the desktop ` +
    `client; without it the agent has nowhere to run.`,
    CODE_TASK_RUNTIME_UNAVAILABLE,
  )

  try {
    for await (const frame of readFrames(reader, {
      firstEventMs,
      idleMs,
      // Doubao's SSE heartbeats are parsed as frames but carry no answer
      // text; without this hook a heartbeat-only stretch would never renew
      // the shim's request-lifecycle idle timer even though the socket is
      // alive (CodeRabbit review, 2026-12-28).
      onChunk: () => { callbacks?.onEvent?.('doubao-activity') },
    })) {
      handle(frame)
      if (ended) break
    }
  } catch (error) {
    // The transport is protocol-agnostic and raises `StreamSilenceError`; the
    // rest of this plugin classifies failures through `DoubaoUpstreamError` and
    // its `kind`. Translate at the boundary instead of teaching the transport
    // about Doubao's error vocabulary — otherwise a watchdog timeout reaches the
    // shim as an unclassified failure and the retry policy never sees it.
    //
    // Partial-answer contract (CodeRabbit PR #33 + round 15): the client
    // ACTUALLY SAW text or reasoning — the delivery flags follow the
    // callbacks' REPORTED writes, not the local buffers. A non-stream caller's
    // buffers (and the cached images, which ship with the RESULT) never
    // became client-visible, so they must not block recovery; an
    // activity-only listener (image requests) reports nothing either.
    const partial = deliveredText || deliveredReasoning
    if (error instanceof StreamParseOverflowError) {
      // The third DoubaoUpstreamError arg is `rateLimited`, NOT retryability
      // (CodeRabbit full-review rounds 10/11 + PR #33): passing `retryable`
      // here cooled the account down as a risk-control hit while reporting
      // the failure as non-retryable.
      //
      // Delivered answer → a TRUNCATED one: `transport: true` would make
      // `isRetryableFailure` auto-retry a turn the client has already seen
      // half of. Nothing delivered → retryable transport recovery — UNLESS a
      // task-runtime error was already identified during this stream: that
      // carries its own recovery semantics and must not be masked by a
      // generic network error (CodeRabbit PR #33).
      if (partial) {
        throw new DoubaoUpstreamError(error.message, undefined, false, { truncated: true })
      }
      if (taskAgentError !== undefined) throw taskRuntimeFailure(taskAgentError)
      // CodeRabbit round 24: an ACKNOWLEDGED task may already be billed, so a
      // later timeout is not a safe-to-resend transport failure — drop the
      // transport flag (isRetryableFailure then returns false, and the shim's
      // x-should-retry stays false). Unacknowledged keeps the retryable
      // transport recovery.
      throw new DoubaoUpstreamError(error.message, undefined, false, turnAcknowledged
        ? { kind: 'network' }
        : { transport: true, kind: 'network' })
    }
    if (error instanceof StreamSilenceError) {
      // Same contract (CodeRabbit PR #33, major): a silence timeout is a
      // TRANSPORT failure, not a risk-control hit. The old conversion passed
      // `error.retryable` (true) into the `rateLimited` slot — a plain timeout
      // cooled the account for minutes as if the slider had fired, while the
      // missing transport flag made it non-retryable. Delivered → truncated;
      // nothing delivered → retryable transport failure.
      if (partial) {
        throw new DoubaoUpstreamError(error.message, undefined, false, { truncated: true })
      }
      // A task-runtime failure already identified in a notify frame must not
      // be masked by a later silent stall either (CodeRabbit round 20).
      if (taskAgentError !== undefined) throw taskRuntimeFailure(taskAgentError)
      // CodeRabbit round 24: acknowledged-task gating, same as the overflow
      // branch above — a confirmed task's timeout is not retryable.
      throw new DoubaoUpstreamError(error.message, undefined, false, turnAcknowledged
        ? { kind: 'network' }
        : { transport: true, kind: 'network' })
    }
    // CodeRabbit round 24: a raw stream-read failure (connection reset before
    // SSE_ACK, a terminated socket, …) used to propagate unclassified, so
    // `transientNetwork` — which only accepts DoubaoUpstreamError — never saw
    // it and the direct path lost its auto-retry, while the gateway path
    // converts the same failure to a transport error. Classify it here under
    // the same partial-answer / acknowledgement contracts as the two budgets
    // above. Already-classified DoubaoUpstreamError and abort errors pass
    // through untouched (streamChat's throwIfAborted owns custom-reason
    // cancellations first).
    if (error instanceof DoubaoUpstreamError) throw error
    // CodeRabbit round 30: a stream rejected with null/undefined
    // (controller.error(null)) would throw a TypeError on the property access
    // and MASK the read failure entirely — optional chaining keeps the
    // AbortError check and lets every other rejection reach the network
    // wrapping below.
    if ((error as { name?: string } | null | undefined)?.name === 'AbortError') throw error
    const readMessage = (error as Error)?.message ?? String(error)
    if (partial) {
      throw new DoubaoUpstreamError(readMessage, undefined, false, { truncated: true })
    }
    if (taskAgentError !== undefined) throw taskRuntimeFailure(taskAgentError)
    throw new DoubaoUpstreamError(readMessage, undefined, false, turnAcknowledged
      ? { kind: 'network' }
      : { transport: true, kind: 'network' })
  }

  const chunkText = texts.join('')
  const notifyText = notifyTexts.join('')
  const raw = assembleReplyText(notifyText, chunkText)
  const text = trimLeadingWhitespace(raw)
  if (taskAgentError !== undefined) {
    // Checked BEFORE the empty-completion branch: the placeholder text is
    // non-empty, so ordering it after would report a generic failure and lose
    // the one fact that matters — the task runtime was never reached.
    throw taskRuntimeFailure(taskAgentError)
  }
  // TERMINAL VERDICT.
  //
  // Only SSE_REPLY_END means the server finished this reply. A socket that
  // closes early (proxy reset, idle timeout, client gone) used to be treated as
  // success: the partial text was returned and the shim wrote
  // finish_reason:"stop" + [DONE], so a truncated answer looked complete.
  //
  // The rule itself lives in `settleStream` so that "ended without an end
  // marker" can never drift into "finished" here while the reference
  // implementation keeps it straight.
  const settlement = settleStream({
    terminated: ended,
    sawContent: texts.length > 0 || notifyTexts.length > 0 || images.length > 0,
    sawToolCall: false,
  })
  if (settlement.truncated) {
    const received = texts.join('').length + notifyTexts.join('').length
    throw new DoubaoUpstreamError(
      `Doubao closed the stream before the reply finished` +
        `${received > 0 ? ` after ${received} characters` : ''}; ` +
        `the answer is incomplete. Retry the turn.`,
      undefined,
      false,
      { truncated: true },
    )
  }

  // A creation streams the same task several times (placeholder → filled), so
  // collapse by URL and keep first-seen order.
  // The notice can also arrive as ordinary reply text. Returning it as the
  // answer would make the plugin look like it "replied" with a policy message
  // and would hide the one fact the user can act on.
  if (isContentModerationNotice(text)) {
    throw new DoubaoUpstreamError(
      `豆包内容审核拦截了这条消息：${text}`,
      undefined,
      false,
      { kind: 'content_blocked' },
    )
  }

  const uniqueImages = [...new Map(images.map((image) => [image.url, image])).values()]
  if (!text && uniqueImages.length === 0) {
    const seen = [...events]
    throw new DoubaoUpstreamError(
      `Doubao returned an empty completion` +
      `${lastEventId ? ` (last event id ${lastEventId})` : ''}` +
      `${seen.length > 0 ? `; events seen: ${seen.join(', ')}` : '; no events at all'}.`,
    )
  }
  return {
    text,
    ...(model !== undefined ? { model } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(reasoningParts.length > 0 ? { reasoningText: reasoningParts.join('') } : {}),
    ...(intentionAgent !== undefined ? { intentionAgent } : {}),
    ...(Object.keys(telemetry).length > 0 ? { telemetry } : {}),
    images: uniqueImages,
    thinking: thinking || blockState.sawThinkingBlock === true || reasoningParts.length > 0,
  }
}

/**
 * Join the two halves of a reply.
 *
 * The opening of every answer arrives in STREAM_MSG_NOTIFY and the remainder as
 * patch deltas in STREAM_CHUNK. Reading only the chunks swallowed the first
 * character of EVERY reply — 「1+1等于2。」 came back as 「+1等于2。」, 「我是豆包」
 * as 「是豆包」 — and nothing failed loudly, which is exactly why it survived.
 *
 * A cumulative chunk stream (one that re-sends what was already delivered)
 * already starts with the notification text; that case is detected rather than
 * concatenated twice. Exported so the rule can be tested without a live stream.
 */
export function assembleReplyText(notifyText: string, chunkText: string): string {
  if (notifyText === '') return chunkText
  if (chunkText === '') return notifyText
  return chunkText.startsWith(notifyText) ? chunkText : notifyText + chunkText
}

/**
 * Trim leading whitespace from an assembled reply.
 *
 * NOTE ON THE NAME: this used to be called `stripPromptEcho` and claimed to
 * remove the echoed user prompt. It does not, and it never did — the echo is
 * handled where it actually occurs (`assembleReplyText`, which detects a
 * cumulative chunk stream instead of concatenating the opening twice). All this
 * function does is drop the padding Doubao sometimes puts before the first
 * token; keeping the old name meant the real echo fix looked redundant and a
 * future reader could "simplify" it away.
 */
function trimLeadingWhitespace(raw: string): string {
  return raw.trimStart()
}

/* ------------------------------------------------------------------ *
 * Non-streaming entry point
 * ------------------------------------------------------------------ */

/**
 * Collect a complete reply. Convenience wrapper over `streamChat` for callers
 * that do not need incremental deltas.
 */
export async function chat(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    /** The session the caller already resolved, so it is not unsealed twice. */
    credentials?: DoubaoCredentials
  } = {},
): Promise<DoubaoChatResult> {
  return streamChat(prompt, options)
}

/**
 * Doubao's failure classes.
 *
 * Deliberately five, not the seven the WorkBuddy route needs: Doubao has a
 * single account with no pool to rotate through, so there is nothing to fail
 * over to and no failover path to classify.
 *
 *   rate_limited     710022004 — risk control wants a slider CAPTCHA. NOT a
 *                    bandwidth limit and NOT transient: the user must clear it
 *                    once in the Doubao client. Retrying in place makes the
 *                    challenge stricter, so this never enters the retry set.
 *   throttled        HTTP 429 or ungraded 710022004. Pause only this account.
 *   quota_exhausted  the account's quota windows (monthly / grant) are spent.
 *   session_dead     credentials unreadable, or the server answers with its
 *                    "session expired" business code. Fix: sign in again.
 *   network          transport failure or timeout.
 *   upstream         anything else Doubao returns.
 */
export type DoubaoErrorKind =
  | 'rate_limited'
  | 'throttled'
  | 'quota_exhausted'
  | 'session_dead'
  | 'network'
  | 'upstream'
  /**
   * The account is routing to the 「工作任务」 agent, whose executing runtime is
   * the desktop app's own process.
   *
   * Kept as its own class because the fix is a single toggle, and calling it
   * `network` (which is where the old classifier dropped it) sends the user to
   * check their Wi-Fi for a problem that is one switch away from solved.
   */
  | 'task_runtime_unavailable'
  /**
   * The prompt is larger than Doubao's own request-body ceiling.
   *
   * Measured 2026-11-22: the wall is on the UTF-8 BYTES of the message text,
   * not on tokens and not on characters — 262,144 ASCII characters pass and
   * 262,145 fail, i.e. exactly 256 KiB. Doubao answers this with 710020202
   * ("common invalid param"), the same code a dead conversation id produces,
   * which is why it used to read as an unexplained parameter error.
   *
   * Its own class because the fix is the host's, not the user's: compact and
   * retry. Reported as CONTEXT_WINDOW_EXCEEDED so that path is taken.
   */
  | 'context_overflow'
  /**
   * Doubao's CONTENT moderation stopped the message — not the risk-control
   * slider, not a broken upstream.
   *
   * Its own class because the only fix is the user's wording: the notice itself
   * says 「涉嫌违反豆包使用规范」 and offers 反馈与举报, and resending identical
   * text only adds to the same record.
   */
  | 'content_blocked'
  /**
   * The server refused the PROJECT the turn asked to be born in (712017004).
   *
   * Its own class because the fix belongs to the user and is in the config, not
   * in the prompt: the configured `projectId` names another account's project,
   * or one deleted since. Left in `upstream` it surfaced as a 502 「SERVER」.
   * which reads as "豆包崩了" and invites a retry -- the one action that cannot
   * help, because every retry carries the same id.
   */
  | 'project_rejected'

/** The server's business code for "this session is not valid". */
const CODE_SESSION_DEAD = 710012001
/** The server's business code for a risk-control slider challenge. */
const CODE_RATE_LIMITED = 710022004
/**
 * `block_type` of the deep-think container.
 *
 * A 深度思考 turn opens one `10040` block (the 「正在思考 / 已完成思考」 shell) and
 * then streams the reasoning as `10000` blocks whose `parent_id` is its id.
 * Captured 2026-10-23.
 */
const THINKING_BLOCK_TYPE = 10040
/**
 * The server's business code when a 「工作任务」 was accepted but its executing
 * runtime could not be reached (`expose_reason: agent_err_real_answer`).
 *
 * This is the signature of "the mode is right, the local runtime is not
 * attached" — the desktop client's CUA runtime registers itself; an external
 * client has nothing to register, so the agent has nowhere to run.
 */
const CODE_TASK_RUNTIME_UNAVAILABLE = 710010702
/**
 * The server's business code for "common invalid param".
 *
 * Observed on a CONTINUATION turn whose remembered `conversation_id` the
 * server no longer accepts (the thread expired or was deleted upstream): the id
 * is the only parameter that differs from a fresh-conversation request, and the
 * same request then fails identically on every retry.
 */
const CODE_INVALID_PARAM = 710020202

/**
 * Whether the upstream rejected the request parameters outright.
 *
 * Callers that were continuing a remembered conversation should drop the id
 * after this failure — keeping it would repeat the same rejection for the rest
 * of the session TTL instead of opening a fresh thread on the next turn.
 * of the session TTL instead of opening a fresh thread.
 */
export function isInvalidParamFailure(error: unknown): boolean {
  return error instanceof DoubaoUpstreamError && error.code === CODE_INVALID_PARAM
}

/** The server's business code for 「违反约束条件」, i.e. this project id is refused. */
const CODE_PROJECT_CONSTRAINT = 712017004

/**
 * Whether the server refused the PROJECT binding rather than the turn.
 *
 * 712017004 answers a `conversation_init` whose `project_id` the signed-in account
 * cannot open -- another account's project, or one deleted since. It is the only
 * failure that proves the configured id itself is wrong, which is why it alone
 * demotes the id: the risk (710022004), quota and network classes all describe the
 * turn or the account, and demoting on those would silently move every later
 * conversation out of a project that is perfectly fine.
 */
export function isProjectRejectedFailure(error: unknown): boolean {
  return error instanceof DoubaoUpstreamError && error.code === CODE_PROJECT_CONSTRAINT
}

/**
 * Map one upstream error onto its class.
 *
 * Order matters: the explicit evidence (code, hint, HTTP status) is consulted
 * before the generic `upstream` bucket, and the old catch-all was wrong — every
 * unrecognised failure was reported as `network`, i.e. "check your connection",
 * for HTTP 400s and business errors that a retry cannot fix.
 */
export function classifyDoubaoFailure(error: DoubaoUpstreamError): DoubaoErrorKind {
  if (error.kindHint !== undefined) return error.kindHint
  if (error.rateLimited) return 'rate_limited'
  if (error.code === CODE_TASK_RUNTIME_UNAVAILABLE) return 'task_runtime_unavailable'
  if (error.code === CODE_SESSION_DEAD) return 'session_dead'
  if (error.code === CODE_PROJECT_CONSTRAINT) return 'project_rejected'
  // A 401 says the cookie jar was not accepted; a 403 says the REQUEST was
  // refused, and on this endpoint that is almost always risk control (a WAF
  // or slider verdict), not an expired login. Treating the two alike is what
  // made a risk-control block DESTROY a live session: the shim answers
  // `session_dead` by calling `revokeSession`, which blanks the account's
  // sealed copy and parks the credential file, so the user is signed out and
  // has to scan a QR code to recover from something that never touched their
  // login. `doubao-auth.ts` already documents the same doubt about 403; this
  // is where it becomes behaviour.
  if (error.httpStatus === 401) return 'session_dead'
  // Not `upstream`: RISK_CHALLENGE is non-retryable and tells the user the
  // one thing that helps (clear the challenge in the Doubao client), where a
  // bare `upstream` reads as "豆包崩了" and invites a retry that cannot work.
  if (error.httpStatus === 403) return 'rate_limited'
  if (error.httpStatus === 429 || error.code === CODE_RATE_LIMITED) return 'throttled'
  if (error.transport) return 'network'
  return 'upstream'
}

/**
 * Whether the host should retry this failure.
 *
 * Deliberately narrow. Re-sending a turn costs quota AND opens a server-side
 * thread, so only a failure that provably never produced an answer qualifies:
 * a transport error before any bytes, or a 5xx. A truncated stream is NOT
 * retryable here — the retry would be a fresh conversation that silently
 * abandons the half-received one, so the user is told instead.
 */
export function isRetryableFailure(error: unknown): boolean {
  if (!(error instanceof DoubaoUpstreamError)) return false
  // CodeRabbit round 31: a TRUNCATED error is never retryable — not for the
  // plugin's dispatch, and not for the CLIENT (x-should-retry / retryable).
  // The synthetic 502 of a gateway error frame would otherwise look like a
  // transient upstream 5xx and let the shim advertise retryability for a task
  // that may still be running server-side.
  if (error.truncated) return false
  // Business verdicts are terminal even when the gateway envelopes them in a
  // 5xx (content moderation is a 502 there, all-accounts-cooling a 503). The
  // HTTP status alone used to call those retryable and let the gateway
  // dispatch resend a request the upstream had already refused for good
  // (CodeRabbit round 19). Only network failures and ordinary upstream 5xx
  // remain retryable.
  const kind = classifyDoubaoFailure(error)
  if (kind !== 'network' && kind !== 'upstream') return false
  if (error.transport) return true
  if (error.httpStatus !== undefined) return error.httpStatus >= 500
  return false
}

/**
 * Whether the GATEWAY DISPATCH layer may resend a failure (CodeRabbit round
 * 19). The gateway reports business rejections with HTTP 502/503 as well —
 * `content_blocked` is a 502 and `all_accounts_cooling` a 503 in its error
 * envelope — so `isRetryableFailure`'s HTTP-status check alone would resend a
 * request the upstream refused for a permanent reason. Classify first: only
 * network failures (transport / upstream_timeout / protocol error) and
 * unclassified upstream 5xx qualify. Validation, moderation, quota, auth,
 * verification and throttling decisions are terminal for this dispatch.
 */
function isTransientGatewayFailure(error: DoubaoUpstreamError): boolean {
  // CodeRabbit round 23: a recognized parameter rejection (710020202) is a
  // permanent business verdict. gatewayStreamChat wraps SSE error frames in a
  // synthetic 502, which would otherwise make it look like a transient
  // upstream 5xx and get resent — the synthetic status must not decide.
  if (error.truncated || isInvalidParamFailure(error) || !isRetryableFailure(error)) return false
  const kind = classifyDoubaoFailure(error)
  if (kind === 'network') return true
  return kind === 'upstream' && (error.httpStatus ?? 0) >= 500
}

/**
 * User-facing text per class.
 *
 * The slider wording matters: it is the one failure the user can actually fix,
 * and the only place they can fix it is the Doubao desktop client — retrying
 * from the Harness will never clear it.
 */
export const DOUBAO_ERROR_HINTS: Readonly<Record<DoubaoErrorKind, string>> = {
  throttled: '上游限流，请等待冷却结束后再试。',
  rate_limited:
    '豆包返回了滑块人机验证判定（710022004 + extra.decision 的 verify/slide）—— 插件不会也无法绕过。'
    + '先对齐网页身份（多数情况就是它引起的）：dsh-connect-doubao-plus-doctor --fingerprint，'
    + '再 --resume 解除本地冷却；仍被要求验证时用 --verify 打开官方页面人工过滑块；'
    + '想彻底避开就用 --relay on 让对话请求走真实浏览器。',
  quota_exhausted:
    '豆包额度已用尽。请等待额度窗口重置，或在豆包客户端查看「订阅与额度管理」。',
  session_dead:
    '豆包登录态失效。请在豆包客户端重新登录，然后重试。',
  network:
    '连接豆包失败（网络或超时）。请检查网络后重试。',
  task_runtime_unavailable:
    '豆包把这个账号路由到了「工作任务」代理，而该任务的执行运行时只存在于豆包客户端进程里，外部客户端接不上。请打开豆包客户端，把输入框上方的开关切回「对话」，然后重试；需要多步执行的话，交给 DSH 自己的工具来做。',
  upstream: '豆包返回了错误响应，请检查请求参数或稍后再试。',
  project_rejected:
    '豆包拒绝了配置里的「项目」（712017004）：这个 projectId 属于另一个账号，或该项目已被删除。'
    + '事后无法把会话移进项目，所以本轮也不会自动重试。'
    + '只填 projectName（插件会按名字重新解析）或清空两项即可恢复；换号后尤其要检查这里。',
  content_blocked:
    '豆包的内容审核拦截了这条消息 —— 不是网络、额度或滑块风控的问题。插件不会也无法绕过内容审核。'
    + '请换一种表达、或把问题拆小后重试；如果是误判，在豆包客户端长按该条消息 →「反馈与举报」。'
    + '反复触发可能导致账号被限制。',
  context_overflow:
    '这次请求的内容超过了豆包单次请求上限（256 KiB 的 UTF-8 文本，约 26 万 ASCII 字符）。请压缩上下文或缩短单条消息后重试；DSH 通常会自动压缩并重发。',
}

/**
 * Whether a text is Doubao's content-moderation notice rather than an answer.
 *
 * Deliberately narrow: a model that EXPLAINS the notice (a user asking
 * 「这句提示是什么意思」) quotes it inside a normal reply, and turning that reply
 * into an error would be worse than showing it. Both a head that names the
 * message as violating and the appeal hint are required, and the text must be
 * short — the real notice is one sentence.
 */
export function isContentModerationNotice(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.length > 200) return false
  // The platform's own wording: names the policy it violated, prints the exact
  // appeal button, and tells you how to reach it. A model explaining the notice
  // paraphrases at least one of the three, which is what keeps it an answer.
  const flagged = /涉嫌违反|违反[^。！？\n]{0,6}使用规范/.test(trimmed)
  const appeal = /反馈与举报/.test(trimmed)
  const instruction = /长按|本条消息|该内容|这条消息/.test(trimmed)
  return flagged && appeal && instruction
}

/**
 * Convert Doubao's exact spent-allowance notice to a non-retryable quota error.
 * Mirrors doubao-work's spentError: preserve the vendor's words and, when
 * stated, the recovery window on Beijing's clock. Ordinary prose is untouched.
 */
export function quotaNoticeFailure(text: string, now: number = Date.now()): DoubaoUpstreamError | undefined {
  const notice = spentNotice(text, now)
  if (notice === undefined) return undefined
  return new DoubaoUpstreamError(
    `豆包：${notice.words}`,
    undefined,
    false,
    { kind: 'quota_exhausted', retryAfterMs: quotaNoticeBackoffMs(notice, now) },
  )
}

/** Build a user-facing message for a Doubao failure. */
/**
 * Whether a failure is the server's slider challenge itself.
 *
 * Excludes the local cooldown: a turn the plugin refused never reached the
 * network, so it has nothing to recover and must not look like a challenge.
 */
export function isRiskChallengeFailure(error: unknown): boolean {
  if (!(error instanceof DoubaoUpstreamError)) return false
  if (error.local) return false
  return error.rateLimited
}

export function describeDoubaoFailure(error: unknown): string {
  if (error instanceof DoubaoUpstreamError) {
    // The cooldown is OURS, not the server's. Saying "被风控" for a turn that was
    // never sent sends the user to the Doubao web page for a challenge that does
    // not exist; the only useful next step is the local reset.
    if (error.local && error.kindHint === 'throttled') return error.message
    if (error.local && error.kindHint === 'quota_exhausted') {
      return `${error.message}（本地已按账号暂停直连；额度恢复后会自动放行，若已升级订阅可运行 dsh-connect-doubao-plus-doctor --resume 解除本地暂停。）`
    }
    if (error.local) {
      return `${error.message}（如果已经在官方页面完成过人机验证，运行 dsh-connect-doubao-plus-doctor --resume 立即解除本地冷却。）`
    }
    return `${DOUBAO_ERROR_HINTS[classifyDoubaoFailure(error)]}（${error.message}）`
  }
  // Not an upstream failure at all — a bug here, not a bad connection.
  return `豆包请求失败：${(error as Error)?.message ?? String(error)}`
}

/** Quick reachability probe that does not consume any inference quota. */
export async function probeAccount(credentials: DoubaoCredentials): Promise<{ ok: boolean; detail: string }> {
  const mode = transportMode()
  if (mode === 'acp') {
    const { cliAvailable, cliVersion } = await import('./doubao-acp.ts')
    if (!cliAvailable()) return { ok: false, detail: '未找到豆包 CLI（@bytedance/doubao-cli）；ACP 传输不可用' }
    const version = cliVersion()
    return { ok: true, detail: `doubao ACP CLI ${version ?? '已安装'} · 传输 acp（零 Cookie）` }
  }
  if (mode === 'gateway') return gatewayProbe()
  if (!credentials.ok) return { ok: false, detail: credentials.reason ?? 'no credentials' }
  const url = buildQueryUrl(ACCOUNT_ENDPOINT)
  const headers = buildHeaders(credentials)
  delete headers['content-type']
  delete headers['last-event-id']
  try {
    const response = await fetch(url, { method: 'GET', headers })
    const payload = (await response.json()) as { data?: { name?: string; is_blocked?: number } }
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` }
    if (payload.data?.name) return { ok: true, detail: 'signed in' }
    return { ok: false, detail: 'session rejected by server' }
  } catch (error) {
    return { ok: false, detail: (error as Error).message }
  }
}

/** Cheap identity reading used to label and de-duplicate accounts. */
export interface DoubaoAccountIdentity {
  userId: string | null
  nickname: string | null
}

/**
 * Read the signed-in account's stable id and display name.
 *
 * Only ever called for a READ-ONLY identity check: it spends no inference
 * quota and changes nothing upstream. The user id is what lets the registry
 * merge a repeated sign-in of the same account instead of growing a duplicate
 * entry every time the user scans again.
 */
export async function fetchAccountIdentity(
  credentials: DoubaoCredentials,
  options: { signal?: AbortSignal | undefined } = {},
): Promise<DoubaoAccountIdentity> {
  if (!credentials.ok) return { userId: null, nickname: null }
  const url = buildQueryUrl(ACCOUNT_ENDPOINT)
  const headers = buildHeaders(credentials)
  delete headers['content-type']
  delete headers['last-event-id']
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    if (!response.ok) return { userId: null, nickname: null }
    const payload = (await response.json()) as {
      data?: {
        name?: unknown
        nickname?: unknown
        user_id?: unknown
        user_id_str?: unknown
        uid?: unknown
      }
    }
    const data = payload.data
    if (data === undefined || data === null) return { userId: null, nickname: null }
    const rawId = data.user_id_str ?? data.user_id ?? data.uid
    const userId = typeof rawId === 'string' && rawId !== ''
      ? rawId
      : typeof rawId === 'number' && Number.isFinite(rawId)
        ? String(rawId)
        : null
    const rawName = data.name ?? data.nickname
    const nickname = typeof rawName === 'string' && rawName.trim() !== '' ? rawName.trim() : null
    return { userId, nickname }
  } catch {
    return { userId: null, nickname: null }
  }
}
