/**
 * The plugin's OWN settings file.
 *
 * Why this exists instead of the host settings service.
 *
 * The Loader hands `apply` a config object and the host can write it back with
 * `settings.mutate`, but on DSH 0.2.1 that whole path is closed to THIS plugin
 * for a reason we could not fix from the outside: the plugin's fiber never
 * reaches ACTIVE (it sits at state 1 = LOADING, next to `hmr`, `credentials` and
 * `skill-mcp-manager`), so `entry.fiber.runtime.Config` is never populated.
 * `ConfigEditor.entries()` keeps the row, `describe()` filters it out, and
 * `mutate()` fails with
 *
 *   No configurable plugin entry "dsh-connect-doubao-plus"
 *
 * which the card surfaced as `保存失败：namespace … missing from describe()`.
 * The observable consequence is that EVERY settings write for this plugin has
 * always been dropped — including the ones a user made by hand — so the switch
 * could never persist, whatever the schema said.
 *
 * Rather than fight a lifecycle we do not control, the two switches live in a
 * file this plugin owns. That is strictly more reliable than the host path:
 * the write is synchronous, atomic (write-temp-then-rename), and the read does
 * not depend on any host service being up.
 *
 * Precedence: the file WINS over the config the Loader passes in, because the
 * file is the only place a write can land. A host config that disagrees is
 * ignored on purpose — trusting it would resurrect the silent-revert bug.
 *
 * @module dsh-connect-doubao-plus/store
 */
import { chmodSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { homeDir } from './doubao-profile.ts'
import { dirname, join } from 'node:path'
import {
  AUTO_CHECKIN_FIELD,
  ENABLED_MODEL_IDS_FIELD,
  IMAGEGEN_PORT_FIELD,
  IMAGEGEN_TOKEN_FIELD,
  PROFILE_DIR_FIELD,
  PROJECT_ID_FIELD,
  PROJECT_NAME_FIELD,
  TOOL_EMULATION_FIELD,
  enabledIdsOf,
  imagegenPortOf,
  imagegenTokenOf,
  isImagegenPort,
  profileDirOf,
  type DoubaoSettings,
} from './doubao-config.ts'

/** Absolute path of the settings file. Mirrors where the credential cache lives. */
export function settingsFilePath(): string {
  return join(homeDir(), '.dsh', 'dsh-connect-doubao.settings.json')
}

/** The subset of a config blob this plugin can persist. */
function normalise(raw: unknown): Partial<DoubaoSettings> {
  const out: Partial<DoubaoSettings> = {}
  const ids = enabledIdsOf(raw)
  if (ids !== undefined) out.enabledModelIds = ids
  const tools = (raw as { toolEmulation?: unknown } | undefined)?.toolEmulation
  if (typeof tools === 'boolean') out.toolEmulation = tools
  const profile = (raw as { profileDir?: unknown } | undefined)?.profileDir
  if (typeof profile === 'string') out.profileDir = profile
  const auto = (raw as { autoCheckin?: unknown } | undefined)?.autoCheckin
  if (typeof auto === 'boolean') out.autoCheckin = auto
  const project = (raw as { projectId?: unknown } | undefined)?.projectId
  if (typeof project === 'string') out.projectId = project
  const projectName = (raw as { projectName?: unknown } | undefined)?.projectName
  if (typeof projectName === 'string') out.projectName = projectName
  const port = (raw as { imagegenPort?: unknown } | undefined)?.imagegenPort
  if (isImagegenPort(port)) out.imagegenPort = port
  const token = (raw as { imagegenToken?: unknown } | undefined)?.imagegenToken
  if (typeof token === 'string') out.imagegenToken = token
  return out
}

/**
 * Read the persisted settings, or `{}` when the file is missing or unusable.
 *
 * Never throws: a corrupt file must not stop the provider from registering, and
 * the caller treats "no file" and "bad file" identically — fall back to what
 * the Loader supplied.
 */
export function readStoredSettings(path: string = settingsFilePath()): Partial<DoubaoSettings> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return {}
  }
  try {
    return normalise(JSON.parse(text) as unknown)
  } catch {
    return {}
  }
}

/**
 * Merge persisted settings over the Loader-supplied config.
 *
 * Only recognised keys are carried, so a hand-edited file cannot inject an
 * unknown field into the live config object.
 *
 * This is the ONE place that folds the schema's `[]` placeholder into
 * `undefined`, because it is the only place that can still tell the two apart.
 * `Config` declares `z.array(z.string()).default([])`, so the Host always hands
 * `apply` an empty array for a user who never saved — indistinguishable from a
 * user who saved an empty list unless the file is consulted. A value coming
 * from the FILE is therefore kept verbatim (`[]` stays `[]` = "ticked none"),
 * while an empty value coming from the config fallback becomes `undefined`
 * (= "not yet configured" → serve the whole catalog).
 */
export function withStoredSettings(config: unknown, path: string = settingsFilePath()): DoubaoSettings {
  const fromConfig = enabledIdsOf(config)
  const base: DoubaoSettings = {
    // `[]` from the Loader is the schema default, not a user choice.
    enabledModelIds: fromConfig === undefined || fromConfig.length === 0 ? undefined : fromConfig,
    toolEmulation: (config as { toolEmulation?: unknown } | undefined)?.toolEmulation !== false,
    profileDir: profileDirOf(config) ?? '',
    autoCheckin: (config as { autoCheckin?: unknown } | undefined)?.autoCheckin === true,
    projectId: typeof (config as { projectId?: unknown } | undefined)?.projectId === 'string'
      ? (config as { projectId: string }).projectId.trim()
      : '',
    projectName: typeof (config as { projectName?: unknown } | undefined)?.projectName === 'string'
      ? (config as { projectName: string }).projectName.trim()
      : '',
    imagegenPort: imagegenPortOf(config) ?? 0,
    imagegenToken: imagegenTokenOf(config) ?? '',
  }
  const stored = readStoredSettings(path)
  return {
    // `??` keeps a stored `[]` (a deliberate "ticked none") rather than
    // falling through to the config fallback.
    enabledModelIds: stored.enabledModelIds ?? base.enabledModelIds,
    toolEmulation: stored.toolEmulation ?? base.toolEmulation,
    profileDir: stored.profileDir ?? base.profileDir,
    autoCheckin: stored.autoCheckin ?? base.autoCheckin,
    projectId: stored.projectId ?? base.projectId,
    projectName: stored.projectName ?? base.projectName,
    imagegenPort: stored.imagegenPort ?? base.imagegenPort,
    imagegenToken: stored.imagegenToken?.trim() ?? base.imagegenToken,
  }
}

/**
 * Persist one field, atomically.
 *
 * Write-temp-then-rename rather than a direct write: a crash mid-write would
 * otherwise leave a truncated JSON file, and `readStoredSettings` would then
 * silently fall back to the Loader config — the exact "my setting vanished"
 * symptom this module exists to remove.
 */
export function writeStoredSetting(
  field: string,
  value: unknown,
  path: string = settingsFilePath(),
): void {
  if (
    field !== ENABLED_MODEL_IDS_FIELD
    && field !== TOOL_EMULATION_FIELD
    && field !== PROFILE_DIR_FIELD
    && field !== AUTO_CHECKIN_FIELD
    && field !== PROJECT_ID_FIELD
    && field !== PROJECT_NAME_FIELD
    && field !== IMAGEGEN_PORT_FIELD
    && field !== IMAGEGEN_TOKEN_FIELD
  ) {
    throw new Error(`field ${field} is not persistable`)
  }
  const next = { ...readStoredSettings(path) }
  if (field === ENABLED_MODEL_IDS_FIELD) {
    if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) {
      throw new Error(`invalid value for ${field}`)
    }
    next.enabledModelIds = value.filter((entry): entry is string => typeof entry === 'string')
  } else if (field === TOOL_EMULATION_FIELD || field === AUTO_CHECKIN_FIELD) {
    if (typeof value !== 'boolean') throw new Error(`invalid value for ${field}`)
    if (field === TOOL_EMULATION_FIELD) next.toolEmulation = value
    else next.autoCheckin = value
  } else if (field === PROJECT_NAME_FIELD) {
    if (typeof value !== 'string') throw new Error(`invalid value for ${field}`)
    const trimmedName = value.trim()
    if (trimmedName === '') delete next.projectName
    else next.projectName = trimmedName
  } else if (field === IMAGEGEN_PORT_FIELD) {
    // A port is a number in a narrow range. Anything else is refused here rather
    // than stored and silently ignored at bind time: a setting that appears to
    // save but never takes effect is the failure mode this module exists to stop.
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new Error(`invalid value for ${field}`)
    }
    if (!isImagegenPort(value)) {
      throw new Error(`${field} must be 0 or between 1024 and 65535`)
    }
    if (value === 0) delete next.imagegenPort
    else next.imagegenPort = value
  } else if (field === IMAGEGEN_TOKEN_FIELD) {
    if (typeof value !== 'string') throw new Error(`invalid value for ${field}`)
    const trimmedToken = value.trim()
    // An empty token means "endpoint closed", which is the absence of the field.
    if (trimmedToken === '') delete next.imagegenToken
    else next.imagegenToken = trimmedToken
  } else if (field === PROJECT_ID_FIELD) {
    // 项目 id 单独一支：写错分支会让 projectId 落进 profileDir，既丢配置又污染
    // 一个毫不相干的字段（profileDir 一旦变脏，模型发现会去读一个不存在的目录）。
    if (typeof value !== 'string') throw new Error(`invalid value for ${field}`)
    const trimmed = value.trim()
    if (trimmed === '') {
      delete next.projectId
    } else if (!/^\d{10,20}$/.test(trimmed)) {
      throw new Error(`${field} must be a numeric project id`)
    } else {
      next.projectId = trimmed
    }
  } else {
    if (typeof value !== 'string') throw new Error(`invalid value for ${field}`)
    next.profileDir = value
  }
  writeSettings(next, path)
}

export interface ImagegenSettingsPatch {
  port?: number
  token?: string
}

/** Save the port and key together. Explicit 0 and empty key override preset values. */
export function writeStoredImagegenSettings(
  patch: ImagegenSettingsPatch,
  path: string = settingsFilePath(),
): void {
  const next = readStoredSettings(path)
  if (patch.port !== undefined) next.imagegenPort = patch.port
  if (patch.token !== undefined) next.imagegenToken = patch.token
  writeSettings(next, path)
}

function writeSettings(next: Partial<DoubaoSettings>, path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid.toString()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(temp, path)
    // 设置里有 profileDir（本机路径）与项目 id：和凭据缓存同级的 0600，别用
    // rename 继承来的默认 0644。Windows 上 POSIX 位无意义，失败就算了。
    try { chmodSync(path, 0o600) } catch { /* Windows / 只读挂载 */ }
  } catch (error: unknown) {
    // A leftover temp file would accumulate on every failed save.
    try { unlinkSync(temp) } catch { /* already gone */ }
    throw error
  }
}
