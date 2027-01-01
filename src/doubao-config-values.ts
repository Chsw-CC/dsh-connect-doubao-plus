/**
 * Peer-free persisted-settings constants, types and readers.
 *
 * This module MUST NOT statically import any Harness host peer
 * (`@deepseek-ai/schemastery`, `@earendil-works/pi-ai`, ...): the standalone
 * `cli-doctor` entry and the persisted store load outside the Host, where
 * those peers do not resolve (CodeRabbit round 18). The schemastery `Config`
 * schema lives in `doubao-config.ts`, which re-exports everything from here.
 *
 * @module dsh-connect-doubao-plus/config-values
 */

/** Name of the model checklist in the settings card. */
export const ENABLED_MODEL_IDS_FIELD = 'enabledModelIds'

/** Shape of this plugin's settings. */
export interface DoubaoSettings {
  /**
   * Catalog ids the user has ticked, or `undefined` when never saved.
   *
   * THREE states, all meaningful:
   *
   *   `undefined` — never saved. The whole catalog is served, so a first-run
   *                 install shows its models.
   *   `[]`        — a saved EMPTY selection. Nothing is served; that is a real
   *                 choice and must not be read as "not configured".
   *   `[a, b]`    — serve exactly these ids.
   *
   * The distinction is carried by {@link withStoredSettings}, which is the only
   * place that can still tell them apart: `Config` declares
   * `z.array(z.string()).default([])`, so the Host always hands `apply` an empty
   * array for a user who never saved, while a saved `[]` in this plugin's own
   * settings file survives as `[]`. Collapsing the two would silently
   * re-publish every entry for a user who had deliberately ticked none.
   */
  enabledModelIds: string[] | undefined
  /**
   * Simulate tool calling in the prompt so Doubao can drive the Harness tools.
   *
   * ON by default: Doubao ignores an OpenAI `tools` array, so the plugin carries
   * this request's DSH-declared tools in the prompt and converts a matching
   * response back to `tool_calls`. The DSH host still enforces its current-session
   * tool permissions and performs the actual workspace operation; this plugin
   * never writes files itself. The selected DSH tool list is the parser allow-list.
   *
   * Work-task models use a separate upstream local runtime and cannot safely
   * execute DSH tools through this path; requests combining them are rejected.
   * The switch can be disabled at any time.
   */
  toolEmulation: boolean
  /**
   * Absolute path to the Doubao profile, or `''` for "detect it yourself".
   *
   * Only needed when the app keeps `User Data` somewhere the four automatic
   * strategies cannot reach — an external drive that is not mounted at scan
   * time, a redirected folder, or a copy the user moved by hand. The card
   * offers a picker for it; the value is validated host-side (it must contain
   * `Default\Network\Cookies`) before it is stored.
   */
  profileDir: string
  /**
   * Claim the daily check-in quota (每日签到 +200) on a timer, once per Beijing day.
   *
   * OFF by default: it grants nothing if the account has no activity, but it does
   * make the plugin talk to Doubao unasked, so it is opt-in like tool emulation.
   */
  autoCheckin: boolean
  /**
   * 豆包「项目」id：新会话直接创建在这个项目里。
   *
   * 归属只能“出生即确定”：建会话的请求体带
   * `option.conversation_init_option.project_id`；事后再 move 会被服务端以
   * 712017004（违反约束条件）拒绝。填了即生效，留空则完全不碰项目。
   * `DSH_DOUBAO_PROJECT_ID` 可作为同等来源，方便探针/脚本不改设置文件时使用。
   */
  projectId: string
  /**
   * 豆包「项目」名称：按名字解析 id，新会话直接建在该项目里。
   *
   * `projectId` 的 id 只能从浏览器会话里抠出来，换号/换设备就失效；名字是用户
   * 在豆包侧栏里真正看得见的标识，所以允许只填名字：插件先按名字在账号里查，
   * 查不到就用 `/im/project/create` 建一个，再把新会话建进去。两者都填时
   * `projectId` 优先（明确的 id 不做任何猜测）。
   */
  projectName: string
  /**
   * Fixed loopback port for the plugin's OpenAI-shaped endpoints.
   *
   * `0` (the default) keeps the existing behaviour: the shim binds an
   * ephemeral 127.0.0.1 port that only pi-ai, inside this process, can reach.
   * A chosen port is what lets an EXTERNAL consumer — `dsh-image-gen`'s
   * openai-compat channel, or any OpenAI images client — name the endpoint in
   * its own settings instead of discovering it per process.
   *
   * The bind is loopback-only either way, and a busy preferred port falls back
   * to the next free one rather than failing plugin start-up.
   */
  imagegenPort: number
  /**
   * Bearer a caller must present to `POST /v1/images/generations`.
   *
   * Any non-empty string the user picks. It is NOT a secret handed to Doubao —
   * Doubao authenticates on the desktop app's cookie jar — it is the gate that
   * keeps a page on the network from reaching a loopback endpoint that spends
   * the user's paid quota. Empty (the default) DISABLES the images endpoint
   * outright, so upgrading the plugin never opens a new listener by accident.
   */
  imagegenToken: string
}

/** The settings field holding the tool-emulation switch. */
export const TOOL_EMULATION_FIELD = 'toolEmulation'

/** The settings field holding a manually chosen profile directory. */
export const PROFILE_DIR_FIELD = 'profileDir'

/** The settings field holding the daily check-in scheduler switch. */
export const AUTO_CHECKIN_FIELD = 'autoCheckin'

/** The settings field holding the target project id. */
export const PROJECT_ID_FIELD = 'projectId'

/** The settings field holding the target project NAME (id resolved at runtime). */
export const PROJECT_NAME_FIELD = 'projectName'

/** The settings field holding the fixed loopback port (0 = ephemeral). */
export const IMAGEGEN_PORT_FIELD = 'imagegenPort'

/** The settings field holding the images-endpoint bearer token. */
export const IMAGEGEN_TOKEN_FIELD = 'imagegenToken'

/** Port bounds this plugin will honour; below 1024 is privileged and refused. */
const IMAGEGEN_PORT_MIN = 1024
const IMAGEGEN_PORT_MAX = 65535

export function isImagegenPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
    && (value === 0 || (value >= IMAGEGEN_PORT_MIN && value <= IMAGEGEN_PORT_MAX))
}

/**
 * The port the shim should try first, or `undefined` for "ephemeral".
 *
 * `DSH_DOUBAO_IMAGEGEN_PORT` is an equal source so a probe or script can point
 * an image client at a known port without touching the settings file. A value
 * of 0 in the host config is its default. An explicitly saved 0 takes
 * precedence when the settings store merges the local override.
 */
export function imagegenPortOf(config: unknown): number | undefined {
  const fromConfig = (config as { imagegenPort?: unknown } | undefined)?.imagegenPort
  const candidates: unknown[] = [
    fromConfig,
    process.env.DSH_DOUBAO_IMAGEGEN_PORT,
  ]
  for (const candidate of candidates) {
    const value = typeof candidate === 'number'
      ? candidate
      : typeof candidate === 'string' && candidate.trim() !== ''
        ? Number(candidate)
        : undefined
    if (isImagegenPort(value) && value !== 0) return value
  }
  return undefined
}

/** The images-endpoint token, or `undefined` when the endpoint is disabled. */
export function imagegenTokenOf(config: unknown): string | undefined {
  const fromConfig = (config as { imagegenToken?: unknown } | undefined)?.imagegenToken
  const value = typeof fromConfig === 'string' && fromConfig.trim() !== ''
    ? fromConfig.trim()
    : process.env.DSH_DOUBAO_IMAGEGEN_TOKEN?.trim() ?? ''
  return value === '' ? undefined : value
}

/** Read the target project id, falling back to `DSH_DOUBAO_PROJECT_ID`. */
export function projectIdOf(config: unknown): string | undefined {
  const fromConfig = (config as { projectId?: unknown } | undefined)?.projectId
  const value = typeof fromConfig === 'string' && fromConfig.trim() !== ''
    ? fromConfig.trim()
    : process.env.DSH_DOUBAO_PROJECT_ID?.trim() ?? ''
  // 项目 id 是服务端下发的十进制字符串：13–20 位数字。这里只挡明显不是 id 的
  // 输入（空串、误填的项目名），不猜测任何具体格式。
  return /^\d{10,20}$/.test(value) ? value : undefined
}

/** Read the target project name, falling back to `DSH_DOUBAO_PROJECT_NAME`. */
export function projectNameOf(config: unknown): string | undefined {
  const fromConfig = (config as { projectName?: unknown } | undefined)?.projectName
  const value = typeof fromConfig === 'string' && fromConfig.trim() !== ''
    ? fromConfig.trim()
    : process.env.DSH_DOUBAO_PROJECT_NAME?.trim() ?? ''
  return value === '' ? undefined : value
}

/** Read the check-in switch out of an arbitrary config snapshot; default OFF. */
export function autoCheckinOf(config: unknown): boolean {
  return (config as { autoCheckin?: unknown } | undefined)?.autoCheckin === true
}

/** Read the chosen profile directory, or `undefined` when it is not set. */
export function profileDirOf(config: unknown): string | undefined {
  const value = (config as { profileDir?: unknown } | undefined)?.profileDir
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Read the switch out of an arbitrary config snapshot; default true. */
export function toolEmulationOf(config: unknown): boolean {
  const value = (config as { toolEmulation?: unknown } | undefined)?.toolEmulation
  return value !== false
}

/** Whether the user has ever saved a selection (i.e. the field is not the default). */
export function isConfigured(config: unknown): boolean {
  return enabledIdsOf(config) !== undefined
}

/** Read a host reference without a runtime dependency on one version of cosmokit. */
export function loaderValue(field: unknown): unknown {
  if (field !== null && typeof field === 'object' && 'get' in field && typeof field.get === 'function') {
    return field.get()
  }
  return field
}

/**
 * The ticked ids, or `undefined` when the field is ABSENT.
 *
 * The absent case is what `enabledModelsOf` keys off to mean "never
 * configured"; a present-but-empty array is a real (empty) selection.
 */
export function enabledIdsOf(config: unknown): string[] | undefined {
  const value = (config as { enabledModelIds?: unknown } | undefined)?.enabledModelIds
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/** Keep an explicit empty checklist. Only withStoredSettings handles the schema default. */
export function effectiveIds(config: unknown): string[] | undefined {
  return enabledIdsOf(config)
}
