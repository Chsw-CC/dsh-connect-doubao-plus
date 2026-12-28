/**
 * DSH Connect Doubao — plugin entrypoint.
 *
 * Assembles three pieces and hands them to the Harness LLM seam:
 *
 *   createDoubaoShim()         loopback HTTP surface + Doubao dialect
 *   createDoubaoAdapter()      pi-ai provider registered into ctx.llm
 *   registerDoubaoQuotaRoute   read-only quota view for the settings card
 *
 * The model catalog is STATIC and REAL: Doubao accepts an explicit
 * `model_item_key`, so selecting an entry genuinely selects that model. See
 * `doubao-catalog.ts` for the four verified keys and the reasoning-effort axis.
 *
 * 参考：dsh-connect-workbuddy 的 provider 注册链路（adapter + 可配置 provider +
 *   模型发现 + webServer 只读路由），结构参照其做法。
 *
 * @module dsh-connect-doubao-plus
 */
import { createDoubaoAdapter } from './doubao-adapter.ts'
import type { PiAiAdapterOptions } from '@deepseek-ai/dsh-llm-pi-ai'
import { createDoubaoShim, pruneImageCache } from './doubao-shim.ts'
import {
  registerDoubaoQuotaRoute,
  registerDoubaoCatalogRoute,
  registerDoubaoSaveRoute,
  registerDoubaoAuthRoute,
  registerDoubaoCliRoute,
  registerDoubaoStatsRoute,
  registerDoubaoCheckinRoute,
  registerDoubaoActivityRoute,
  registerDoubaoImagegenRoute,
  registerDoubaoAboutImageRoute,
} from './doubao-status.ts'
import { DoubaoStatsTracker } from './doubao-stats.ts'
import { setProfileOverride } from './doubao-profile.ts'
import type { WebServerLike } from './doubao-status.ts'
import {
  DOUBAO_CONTEXT_WINDOW,
  DOUBAO_MAX_TOKENS,
  DOUBAO_MODELS,
  DOUBAO_PROVIDER,
  DOUBAO_PROVIDER_DISPLAY_NAME,
  discoverDoubaoModels,
  enabledModelsOf,
  supportsImageInput,
} from './doubao-catalog.ts'
import { Config } from './doubao-config.ts'
import { ENABLED_MODEL_IDS_FIELD, autoCheckinOf, effectiveIds, loaderValue, profileDirOf, projectIdOf, projectNameOf, toolEmulationOf } from './doubao-config-values.ts'
import { writeStoredImagegenSettings, writeStoredSetting, readStoredSettings, withStoredSettings } from './doubao-store.ts'
import { liveModels, invalidateDiscovery, discoverAllCachedModels, refreshDiscovery, peekModels } from './doubao-discovery.ts'
import { CHECKIN_SEALED, startDoubaoAutoCheckin, invalidateCheckinCache } from './doubao-checkin.ts'
import { registerDoubaoGatewayAuthRoute } from './doubao-gateway-auth-route.ts'
import { fetchQuota, invalidateQuotaCache } from './doubao-quota.ts'
import { installAccountProvider } from './doubao-accounts.ts'
import type { DoubaoSettings } from './doubao-config.ts'

export const PLUGIN_ID = 'dsh-connect-doubao-plus'
export const PLUGIN_NAME = 'DSH Connect Doubao'

/**
 * Diagnostic trail for the settings-presentation registration.
 *
 * `settings.configure()` is what makes this plugin a settings namespace, and it
 * can fail in four completely different places without raising: the inject
 * child never runs (no `settings` service), `ctx.effect` never runs, the call
 * itself throws, or it succeeds and the host still does not list us. Those look
 * identical from the outside — a missing namespace — so each step records
 * whether it was reached and the save route reports the trail.
 */
export const presentationDiag: {
  injectRan?: boolean
  hasSettings?: boolean
  hasFiber?: boolean
  effectRan?: boolean
  configureRan?: boolean
  error?: string
  /** Entry ids the host's config editor actually holds, as seen from the settings service. */
  editorEntries?: string[]
  /** Why enumerating them failed, when it did. */
  editorError?: string
  /** `ctx.fiber.entry.options.id` — the id `settings.mutate()` resolves against. */
  fiberEntryId?: string
  /** The namespace this plugin asks the save route to write into. */
  settingsNs?: string
} = {}
/**
 * The plugin's Cordis name — the value the Loader and the Settings service key
 * on. It must be the ENTRY ID, not a human-readable title.
 *
 * Two working siblings prove the rule: `dsh-connect-trae` and
 * `dsh-connect-workbuddy` both export `name === their entry id`, and both have
 * a namespace in `settings.describe()`. This plugin exported
 * `'DSH Connect Doubao'`, and its namespace was the ONE absent from a 28-entry
 * `describe()` list even though it calls `settings.configure()` exactly like
 * they do. A display title is not an identifier; the settings row never existed
 * because nothing registered under that name.
 */
export const name = PLUGIN_ID

export * from './doubao-auth.ts'
export * from './doubao-upstream.ts'
export * from './doubao-quota.ts'
export * from './doubao-catalog.ts'
export * from './doubao-config.ts'
export {
  liveModels,
  peekModels,
  invalidateDiscovery,
  refreshDiscovery,
  discoverModels,
  discoverAllCachedModels,
  DISCOVERY_TTL_MS,
} from './doubao-discovery.ts'
export { createDoubaoAdapter, DOUBAO_STREAM_IDLE_TIMEOUT_MS } from './doubao-adapter.ts'
export {
  IMAGEGEN_ALT_PATH,
  IMAGEGEN_MAX_IMAGES,
  IMAGEGEN_PATH,
  ImagegenDownloadError,
  downloadImageBytes,
  imageToDataItem,
  imagegenTokenOk,
  parseImagesBody,
  sniffImageType,
  validPrompt,
  type ImagesDataItem,
  type ImagesRequest,
} from './doubao-imagegen.ts'
export {
  createDoubaoShim,
  buildPrompt,
  fitPromptToByteBudget,
  overflowIfOversized,
  type DoubaoShim,
} from './doubao-shim.ts'
export * from './doubao-tools.ts'
export * from './doubao-tokens.ts'
export * from './doubao-stats.ts'
export {
  doubaoQuotaView,
  registerDoubaoQuotaRoute,
  registerDoubaoCatalogRoute,
  registerDoubaoSaveRoute,
  registerDoubaoAuthRoute,
  registerDoubaoCliRoute,
  registerDoubaoStatsRoute,
  registerDoubaoCheckinRoute,
  registerDoubaoActivityRoute,
  registerDoubaoImagegenRoute,
  registerDoubaoAboutImageRoute,
  DOUBAO_QUOTA_PATH,
  DOUBAO_ACTIVITY_PATH,
  DOUBAO_QQ_GROUP_IMAGE_PATH,
  DOUBAO_QQ_GROUP_NUMBER,
  DOUBAO_CATALOG_PATH,
  DOUBAO_SAVE_PATH,
  DOUBAO_AUTH_PATH,
  DOUBAO_CLI_PATH,
  DOUBAO_STATS_PATH,
  DOUBAO_IMAGEGEN_PATH,
} from './doubao-status.ts'
// `Config` is re-exported (not redefined) from './doubao-config.ts' above: the
// Loader needs it as a real schemastery schema on this entry module.

/**
 * Settings namespace for this provider's configurable entry.
 *
 * DEPRECATED as a name to use: the Host resolves a provider's namespace by
 * EXACT match against the Loader entry id, which a profile chooses. Use
 * {@link settingsNamespaceOf}, which reads the entry the Loader actually made.
 * Kept as a documented fallback for hosts that expose no entry id.
 */
export const DOUBAO_SETTINGS_NS = 'llm:doubao'

/**
 * Minimal structural type for the context this plugin touches.
 *
 * Declared structurally rather than imported from `@deepseek-ai/cordis` so the
 * package builds and typechecks without the peer dependency installed. At
 * runtime Cordis passes a real `Context`, which satisfies this shape.
 */
export type DoubaoAdapterRelease = (() => void) & { replace?: (ids: string[]) => void }

export interface DoubaoPluginContext {
  llm: {
    registerAdapter(ids: string[], adapter: unknown): DoubaoAdapterRelease
    registerConfigurableProviders(entries: Array<{
      provider: string
      displayName: string
      settingsNs: string
      settingsPath: string[]
      declared: boolean
    }>): () => void
    registerModelDiscovery(
      ns: string,
      fn: (request: { provider?: string }) => Promise<Array<{
        id: string
        name: string
        contextWindow: number
        maxTokens: number
        inputModalities: ('text' | 'image')[]
      }>>,
    ): () => void
  }
  inject(names: string[], apply: (webCtx: never) => void): void
  on(name: 'loader/volatile-update', listener: () => void): unknown
  effect(fn: () => (() => void) | void): void
  logger: { error(message: string, error?: unknown): void; warn?(message: string, error?: unknown): void }
  get?(name: 'attachments'): ReturnType<NonNullable<PiAiAdapterOptions['resolveAttachments']>>
}

/**
 * A bare `apply` export (not a `plugin = { ... }` object): the Loader reads
 * `name` / `inject` / `Config` / `apply` as named exports of the entry module.
 * `name` is exported above, next to PLUGIN_ID, which is what it must equal.
 */

/**
 * Services required before the provider may register.
 *
 * `inject: ['llm']` is REQUIRED, not decorative. Cordis only exposes a service
 * to a plugin that declared it, and touching `ctx.llm` without the declaration
 * throws `cannot get property "llm" without inject` from inside `apply()` — which
 * takes the whole plugin down silently: no provider, no quota route, and only a
 * log line to show for it. Verified against a real DSH 0.2.0-rc.2 host (M5-B).
 *
 * `webServer` is deliberately NOT listed: it mounts later, and on Desktop it may
 * never appear, so listing it would hold the entire plugin back forever. The
 * quota route waits on a NESTED `ctx.inject(['webServer'], ...)` instead.
 *
 * `settings` is a soft probe (`ctx.get`), not an inject entry: the settings
 * surface differs by host line, and Cordis' gate is hard enough that naming a
 * service this host does not provide stops `apply` from ever running.
 */
export const inject = ['llm']

/**
 * The namespace the HOST actually serves this plugin's config under.
 *
 * The Host resolves a provider's namespace by EXACT match, and the namespace it
 * serves is the Loader entry id — which a profile may mount as
 * `dsh-connect-doubao-plus` or, as the live Desktop host does, as an include. A
 * guessed name that misses makes the config entry read as unconfigured and the
 * model's settings disappear. So ask the Loader entry, with the declared id as
 * the documented fallback.
 */
export function settingsNamespaceOf(ctx: unknown): string {
  const entry = (ctx as { fiber?: { entry?: { options?: { id?: string } } } }).fiber?.entry
  return entry?.options?.id ?? PLUGIN_ID
}

/**
 * Wire the provider and the read-only routes.
 *
 * `apply` wires every disposer into one `ctx.effect`, so unloading the plugin
 * releases the shim's port, the adapter, the directory entry, the discovery
 * callback and the HTTP routes — nothing outlives the plugin.
 */
export function apply(ctx: DoubaoPluginContext, config: ReturnType<typeof Config> | Partial<DoubaoSettings> = {}): void {
  let shim: ReturnType<typeof createDoubaoShim> | undefined
  let adapterRelease: DoubaoAdapterRelease | undefined
  let directoryRelease: (() => void) | undefined
  let discoveryRelease: (() => void) | undefined
  let stopCheckin: (() => void) | undefined
  let disposed = false

  const disposeProvider = (): void => {
    if (disposed) return
    disposed = true
    const activeShim = shim
    shim = undefined
    for (const release of [stopCheckin, discoveryRelease, directoryRelease, adapterRelease]) {
      try {
        release?.()
      } catch (error) {
        ctx.logger.error('dsh-connect-doubao-plus: provider disposal failed', error)
      }
    }
    void activeShim?.close().catch(error => {
      ctx.logger.error('dsh-connect-doubao-plus: shim disposal failed', error)
    })
  }

  // The namespace the host serves, resolved once from the Loader entry.
  const settingsNs = settingsNamespaceOf(ctx)
  // Merge a fresh host snapshot with the settings card’s saved overrides.
  let current: DoubaoSettings = withStoredSettings(config)
  const imagegenPortAtStart = current.imagegenPort

  // Point credential discovery at the user's choice before ANY caller runs.
  // `apply` is the only place that sees the stored settings this early, and the
  // shim/quota/adapter all reach for credentials through the module-level
  // resolver — so the override has to be installed here, not lazily.
  setProfileOverride(profileDirOf(current))

  // Install the multi-account resolver before anything reads credentials. On a
  // fresh install it adopts the legacy single session as account #1; with no
  // session at all it stays out of the way and the legacy path reports "sign
  // in", exactly as before.
  installAccountProvider()

  // 把「宿主配置里写的项目」补进插件自己的设置文件。
  //
  // 两个来源都合法：用户可以在 profile 的 cordis.patch.yml 里配置（不必碰
  // ~/.dsh），也可以走插件设置卡。但 doctor / probe 这类独立进程只读插件
  // 文件——只配在宿主里时它们会误报「未配置」。这里做一次单向补齐（文件为
  // 空才写），文件里的值永远不会被宿主覆盖。
  try {
    const stored = readStoredSettings()
    if (typeof stored.projectId !== 'string' || stored.projectId === '') {
      const configuredId = projectIdOf(current)
      if (configuredId !== undefined) writeStoredSetting('projectId', configuredId)
    }
    if (typeof stored.projectName !== 'string' || stored.projectName === '') {
      const configuredName = projectNameOf(current)
      if (configuredName !== undefined) writeStoredSetting('projectName', configuredName)
    }
  } catch { /* 设置文件不可写也不影响服务：归档仍按 current 里的配置走 */ }

  let notifyAdapters = (): void => {}

  const stats = new DoubaoStatsTracker()

  try {
    shim = createDoubaoShim({
      // Read live so a settings change takes effect without a host restart.
      toolEmulation: () => toolEmulationOf(current),
      // 新会话自动归档到配置的豆包「项目」；留空则不归档。
      projectId: () => projectIdOf(current),
      // 只填名字也能归档：先按名字查账号里的项目，没有就建一个。
      projectName: () => projectNameOf(current),
      // 固定端口只在构造时读一次：端口是一个 socket 绑定，中途挪位置会打断
      // 已经连上的每一路连接。改端口要重启宿主，这是这套设置里唯一的非即时项。
      imagegenPort: () => imagegenPortAtStart || undefined,
      // 生图端点的 token 每请求读，所以保存即生效。
      imagegenToken: () => current.imagegenToken || undefined,
      stats,
    })
    // Tell the user the port the image endpoint actually landed on: the whole
    // point of `imagegenPort` is to name it once in the caller's settings, and a
    // preferred port that was busy silently fell back to a random one.
    if (current.imagegenToken !== '') {
      void Promise.resolve(shim.baseUrl())
        .then((origin) => {
          process.stderr.write(
            `[imagegen] 豆包生图端点已开启：POST ${origin}/v1/images/generations`
            + `（Bearer 填你在设置里选的那个 token；分辨率由豆包服务端决定）\n`,
          )
        })
        .catch(() => { /* the shim logs its own bind failure */ })
    }
    let invalidateAdapter: (() => void) | undefined
    let setEnabledModelIds: ((ids: string[] | undefined) => void) | undefined
    notifyAdapters = (): void => {
      if (disposed) return
      invalidateAdapter?.()
      try {
        adapterRelease?.replace?.([DOUBAO_PROVIDER])
      } catch {
        /* registration may have already been disposed */
      }
    }
    // Adapter creation and provider registration are optional to the rest of
    // the plugin. Keep their failure isolated: settings, routes and check-in
    // still need to run so the user can inspect and repair the installation.
    try {
      const { adapter, invalidate, setEnabledModelIds: applyEnabledModelIds } = createDoubaoAdapter({
        shim,
        enabledModelIds: effectiveIds(current),
        modelsProvider: liveModels,
        resolveAttachments: () => ctx.get?.('attachments'),
        onBaseUrlReady: notifyAdapters,
      })
      invalidateAdapter = invalidate
      let adapterRegistration: DoubaoAdapterRelease | undefined
      let directoryRegistration: (() => void) | undefined
      try {
        // Register the adapter first: an empty INITIAL registration is invalid
        // (`INVALID_ADAPTER`), whereas releasing a landed one is always legal.
        adapterRegistration = ctx.llm.registerAdapter([DOUBAO_PROVIDER], adapter)
        adapterRelease = adapterRegistration
        directoryRegistration = ctx.llm.registerConfigurableProviders([
          {
            provider: DOUBAO_PROVIDER,
            displayName: DOUBAO_PROVIDER_DISPLAY_NAME,
            settingsNs,
            settingsPath: [],
            declared: false,
          },
        ])
        directoryRelease = directoryRegistration
      } catch (error) {
        // Roll back whichever half of the provider registration landed.
        try { directoryRegistration?.() } catch { /* already released */ }
        try { adapterRegistration?.() } catch { /* already released */ }
        adapterRelease = undefined
        directoryRelease = undefined
        invalidateAdapter = undefined
        throw error
      }
      setEnabledModelIds = applyEnabledModelIds
    } catch (error: unknown) {
      ctx.logger.error('dsh-connect-doubao-plus: provider registration failed', error)
    }

    // Daily check-in. Started unconditionally, gated by the LIVE setting instead:
    // `enabled` is re-read on every tick, so turning the switch on or off in the
    // card takes effect without a host restart, and a disabled plugin idles on one
    // timer wake-up per ten minutes rather than on a request.
    // Sealed: no timer at all, so a sealed build cannot wake up and call out.
    const checkinTimer = CHECKIN_SEALED
      ? { stop: () => {}, runNow: async () => null }
      : startDoubaoAutoCheckin({ enabled: () => autoCheckinOf(current) })

    stopCheckin = () => checkinTimer.stop()
    ctx.effect(() => disposeProvider)

    // The shim's port is ephemeral and resolved per model read, so the first
    // snapshot after startup already points at the live port.
    invalidateAdapter?.()

    // Warm the quota cache before the first turn. The shim bounds a cold read
    // (see `quotaGate`), but a warm cache removes the wait entirely — and this
    // is the one moment where a 10-second round trip costs nobody anything.
    void Promise.resolve(fetchQuota()).catch(() => {})

    // Trim the generated-picture cache off the request path: it is pure disk
    // housekeeping, and a failure here must never delay (or fail) activation.
    void pruneImageCache().catch(() => {})

    // Populate the live HTTP model catalog asynchronously so pure browser-login
    // installs (with no desktop Preferences file) still see the full model list.
    void refreshDiscovery().then(() => {
      notifyAdapters()
    }).catch(() => {})

    // Model discovery publishes the catalog, filtered by the user's ticked
    // entries. The list itself comes from live HTTP + the CLIENT'S OWN CACHE
    // (see doubao-discovery.ts), so a model Doubao ships appears here without
    // a plugin release; the static catalog is only the fallback.
    //
    // The checklist decides which entries exist in DSH's model picker. Routing
    // is a separate axis: the picked entry travels as `model_item_key`, and
    // `input_skill` (生图) is a third axis on top of that.
    // CodeRabbit round 25: only publish the model catalog when the adapter
    // registration actually landed (adapterRelease set). If provider
    // registration failed and was rolled back, listing Doubao models in the
    // picker would offer models with no adapter behind them — the user picks
    // one and gets an opaque provider error. Settings, routes and check-in
    // still run regardless.
    if (adapterRelease !== undefined) {
      try {
        discoveryRelease = ctx.llm.registerModelDiscovery(settingsNs, async (request) => {
          if (request.provider !== undefined && request.provider !== DOUBAO_PROVIDER) return []
          const catalog = await refreshDiscovery()
          return enabledModelsOf(effectiveIds(current), catalog).map(model => ({
            id: model.id,
            name: model.name,
            contextWindow: DOUBAO_CONTEXT_WINDOW,
            maxTokens: DOUBAO_MAX_TOKENS,
            inputModalities: supportsImageInput(model.id) ? ['text' as const, 'image' as const] : ['text' as const],
          }))
        })
      } catch (error: unknown) {
        // Discovery is optional: the provider still streams without it.
        ctx.logger.error('dsh-connect-doubao-plus: model discovery registration failed', error)
      }
    }

    /**
     * Settings presentation, via a NESTED `ctx.inject(['settings'], ...)`.
     *
     * This used to be a soft `ctx.get('settings')` probe at apply time, and that
     * is why this plugin's settings row never existed: `apply` can run BEFORE
     * the settings service is mounted, so the probe returned `undefined` and
     * `configure()` was simply never called — no error, no retry, and the
     * namespace stayed absent from `settings.describe()` while
     * `dsh-connect-trae` and `dsh-connect-workbuddy` were both listed.
     *
     * Both working siblings use an inject child for exactly this reason: the
     * child is held back until the service exists, and re-runs if it is replaced.
     * The soft probe stays only as the fallback for hosts that never provide
     * `settings` at all (that is also why `settings` is not in the top-level
     * `inject`, which would stop `apply` from running entirely).
     */
    const presentationOwner = (ctx as unknown as { fiber?: unknown }).fiber
    try {
      if (typeof ctx.inject === 'function') {
        // `configEditor` is injected alongside `settings` on purpose. Without it
        // Cordis refuses even to READ `settingsCtx.configEditor`
        // ("cannot get property \"configEditor\" without inject"), which is why the
        // first version of this probe could not tell "entry absent" apart from
        // "entry present but schemaless".
        // `configEditor` is deliberately NOT in this array. It brings its own
        // dependency on `profileContext`, and a child that demands a service the
        // host does not provide never activates — which would take the card with
        // it. The probe below asks for it separately, so a failure there costs
        // only the diagnostic.
        ctx.inject(['settings'], (settingsCtx: never) => {
          const child = settingsCtx as unknown as {
            settings?: { configure(presentation: { auto?: boolean }, owner?: unknown): () => void }
            effect?: (fn: () => unknown) => unknown
          }
          presentationDiag.injectRan = true
          presentationDiag.hasSettings = child.settings !== undefined
          presentationDiag.hasFiber = presentationOwner !== undefined
          // The id the host keys settings on. `mutate` looks entries up by
          // `options.id`, so recording it lets the probe compare the two directly
          // instead of inferring it from an error message.
          presentationDiag.fiberEntryId = String(
            (presentationOwner as { entry?: { options?: { id?: unknown } } } | undefined)?.entry?.options?.id,
          )
          presentationDiag.settingsNs = settingsNs
          const settings = child.settings
          if (settings === undefined || typeof settings.configure !== 'function') return
          // The working reference (`@opencode2dsh/dsh-plugin`) claims the page with
          // `configure({ auto: false }, ...)` registered on the CHILD effect, not the
          // outer one — `auto: true` asks the host to synthesise a form from the
          // schema, which is not what a plugin that ships its own card wants.
          const claim = (): unknown => {
            presentationDiag.effectRan = true
            const dispose = settings.configure({ auto: false }, presentationOwner)
            presentationDiag.configureRan = true
            return dispose
          }
          if (typeof child.effect === 'function') child.effect.call(settingsCtx, claim)
          else claim()
        })
        // Diagnostic-only sibling. `ConfigEditor.entries()` keeps a Loader entry
        // only when its parent is an `include` AND its id is unique across the
        // profile, so for the save route "not in configEditor" and "not unique"
        // are the same symptom. Asking here costs one extra service and cannot
        // stop the card from working if it is unavailable.
        ctx.inject(['configEditor'], (editorCtx: never) => {
          try {
            const editor = editorCtx as unknown as {
              configEditor?: {
                entries?: () => Array<{
                  options?: { id?: unknown }
                  parent?: { tree?: { ctx?: { fiber?: { entry?: { id?: unknown } } } } }
                  fiber?: { state?: unknown; runtime?: { Config?: unknown } }
                }>
              }
            }
            const rows = typeof editor.configEditor?.entries === 'function' ? editor.configEditor.entries() : undefined
            if (rows === undefined) {
              presentationDiag.editorError = 'configEditor present but no entries()'
              return
            }
            presentationDiag.editorEntries = rows.map(row => {
              const runtime = row.fiber?.runtime as { Config?: unknown } | null | undefined
              const config = runtime?.Config as { toJSON?: unknown } | undefined
              const ours = String(row.options?.id) === PLUGIN_ID ? ':ours' : ''
              return `${String(row.options?.id)}@${String(row.fiber?.state)}${config === undefined ? ':noschema' : ':schema'}${ours}`
            })
          } catch (error: unknown) {
            presentationDiag.editorError = (error as Error)?.message ?? String(error)
          }
        })
      }
    } catch (error: unknown) {
      presentationDiag.error = (error as Error)?.message ?? String(error)
      ctx.logger.error('dsh-connect-doubao-plus: settings presentation registration failed', error)
    }

    // Re-filter the picker whenever a settings write lands.
    //
    // The loader event only names changed paths. Read current values from
    // the original references and keep saved card settings authoritative.
    const onSettingsChanged = (): void => {
      const previousProfile = profileDirOf(current)
      current = withStoredSettings(config)
      if (profileDirOf(current) !== previousProfile) setProfileOverride(profileDirOf(current))
      setEnabledModelIds?.(effectiveIds(current))
      notifyAdapters()
    }
    try {
      ctx.on('loader/volatile-update', onSettingsChanged)
    } catch { /* the event does not exist on this host line */ }

    ctx.inject(['webServer'], (webCtx) => {
      const routeCtx = webCtx as { webServer: WebServerLike; effect: DoubaoPluginContext['effect'] }
      const routes: Array<() => void> = []
      const disposeRoutes = (): void => {
        for (const release of routes.splice(0).reverse()) {
          try {
            release()
          } catch (error) {
            ctx.logger.error('dsh-connect-doubao-plus: web route disposal failed', error)
          }
        }
      }
      const refreshModels = async (): Promise<void> => { await refreshDiscovery({ force: true }) }
      const refreshAfterAccountChange = (): void => {
        void refreshModels().then(notifyAdapters).catch(() => {})
      }

      try {
        routes.push(registerDoubaoQuotaRoute(routeCtx))
        routes.push(registerDoubaoCatalogRoute(routeCtx, {
          modelsProvider: liveModels,
          refreshModels,
          onRefreshed: notifyAdapters,
        }))
        routes.push(registerDoubaoSaveRoute(routeCtx, {
          write: writeStoredSetting,
          read: readStoredSettings,
          diagnostics: () => ({ ...presentationDiag, pluginName: name }),
          onApplied: onSettingsChanged,
        }))
        routes.push(registerDoubaoAuthRoute(routeCtx, { onSignedIn: refreshAfterAccountChange }))
        routes.push(registerDoubaoCliRoute(routeCtx))
        routes.push(registerDoubaoStatsRoute(routeCtx, {
          read: () => shim?.stats() ?? stats.snapshot(0),
          reset: () => stats.reset(),
        }))
        routes.push(registerDoubaoActivityRoute(routeCtx))
        routes.push(registerDoubaoAboutImageRoute(routeCtx))
        routes.push(registerDoubaoImagegenRoute(routeCtx, {
          status: () => ({
            enabled: shim?.imagesEnabled() === true,
            origin: shim?.baseUrlSync(),
            port: current.imagegenPort,
            restartRequired: current.imagegenPort !== imagegenPortAtStart,
          }),
          settings: {
            readKey: () => {
              const raw = readStoredSettings().imagegenToken ?? loaderValue(config.imagegenToken)
              const token = typeof raw === 'string' ? raw.trim() : undefined
              return token === current.imagegenToken && token !== '' ? token : undefined
            },
            write: (patch) => {
              writeStoredImagegenSettings(patch)
              current = withStoredSettings(config)
            },
          },
        }))
        routes.push(registerDoubaoCheckinRoute(routeCtx, { onClaimed: () => invalidateQuotaCache() }))
        routes.push(registerDoubaoGatewayAuthRoute(routeCtx))
        routeCtx.effect(() => disposeRoutes)
      } catch (error) {
        disposeRoutes()
        ctx.logger.error('dsh-connect-doubao-plus: web route registration failed', error)
      }
    })
  } catch (error: unknown) {
    ctx.logger.error('dsh-connect-doubao-plus: plugin initialization failed', error)
    disposeProvider()
  }
}

/**
 * The same four fields the entry exports by name.
 *
 * DSH 0.3 resolves a plugin from the module's default export when one exists,
 * and reads the settings schema from `runtime.Config`. A default export that
 * omits `Config` therefore made the plugin look schema-less: the model settings
 * row vanished even though `settings.configure()` had succeeded.
 */
export default { name, inject, apply, Config }
