/**
 * An unsupported pi-ai version disables the provider, not the whole plugin.
 *
 * The settings card, HTTP routes and check-in timer are what a user needs to
 * diagnose and repair the installation, so an adapter failure must stay
 * isolated from their registration.
 *
 * Real-entry loading under a hoisted pi-ai@0.82.1 was verified out-of-band
 * (CodeRabbit review, 2026-12-28): that release's dist/index.js re-exports
 * `createProvider` (`export * from "./models.js"`, declared in
 * dist/models.js) and its `./api/*` export wildcard covers
 * `api/openai-completions.lazy` (dist/api/openai-completions.lazy.js exports
 * `openAICompletionsApi`). Both static imports in doubao-adapter.ts resolve,
 * so the module loads, the version assertion inside createDoubaoAdapter runs
 * under the isolation try/catch tested here, and the settings card and routes
 * still register. This test mocks the adapter module, so it covers the
 * RUNTIME-failure half of the isolation; the export-surface half is the
 * static check recorded above.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/doubao-adapter.ts', () => ({
  createDoubaoAdapter: vi.fn(() => {
    throw new Error('unsupported @earendil-works/pi-ai@0.82.1')
  }),
  DOUBAO_STREAM_IDLE_TIMEOUT_MS: 0,
}))

vi.mock('../src/doubao-status.ts', () => {
  const release = () => () => {}
  return {
    doubaoQuotaView: vi.fn(),
    registerDoubaoQuotaRoute: vi.fn(release),
    registerDoubaoCatalogRoute: vi.fn(release),
    registerDoubaoSaveRoute: vi.fn(release),
    registerDoubaoAuthRoute: vi.fn(release),
    registerDoubaoCliRoute: vi.fn(release),
    registerDoubaoStatsRoute: vi.fn(release),
    registerDoubaoCheckinRoute: vi.fn(release),
    registerDoubaoActivityRoute: vi.fn(release),
    registerDoubaoImagegenRoute: vi.fn(release),
    registerDoubaoAboutImageRoute: vi.fn(release),
    DOUBAO_QUOTA_PATH: '/quota',
    DOUBAO_ACTIVITY_PATH: '/activity',
    DOUBAO_QQ_GROUP_IMAGE_PATH: '/qq-group-image',
    DOUBAO_QQ_GROUP_NUMBER: '0',
    DOUBAO_CATALOG_PATH: '/catalog',
    DOUBAO_SAVE_PATH: '/save',
    DOUBAO_AUTH_PATH: '/auth',
    DOUBAO_CLI_PATH: '/cli',
    DOUBAO_STATS_PATH: '/stats',
    DOUBAO_IMAGEGEN_PATH: '/imagegen',
  }
})

vi.mock('../src/doubao-gateway-auth-route.ts', () => ({
  registerDoubaoGatewayAuthRoute: vi.fn(() => () => {}),
}))

vi.mock('../src/doubao-checkin.ts', () => ({
  CHECKIN_SEALED: false,
  startDoubaoAutoCheckin: vi.fn(() => ({ stop: vi.fn(), runNow: vi.fn(async () => null) })),
  invalidateCheckinCache: vi.fn(),
}))

vi.mock('../src/doubao-discovery.ts', () => ({
  liveModels: () => [],
  peekModels: () => [],
  invalidateDiscovery: vi.fn(),
  refreshDiscovery: vi.fn(async () => []),
  discoverModels: vi.fn(async () => []),
  discoverAllCachedModels: vi.fn(async () => []),
  DISCOVERY_TTL_MS: 0,
}))

vi.mock('../src/doubao-quota.ts', () => ({
  fetchQuota: vi.fn(async () => ({})),
  invalidateQuotaCache: vi.fn(),
}))

vi.mock('../src/doubao-accounts.ts', () => ({ installAccountProvider: vi.fn() }))

vi.mock('../src/doubao-stats.ts', () => ({ DoubaoStatsTracker: class {} }))

vi.mock('../src/doubao-shim.ts', () => ({
  createDoubaoShim: vi.fn(() => ({
    baseUrlSync: () => 'http://127.0.0.1:1',
    close: vi.fn(async () => {}),
  })),
  pruneImageCache: vi.fn(async () => {}),
  buildPrompt: vi.fn(),
  fitPromptToByteBudget: vi.fn(),
  overflowIfOversized: vi.fn(),
}))

vi.mock('../src/doubao-store.ts', async (importOriginal) => {
  const store = await importOriginal<typeof import('../src/doubao-store.ts')>()
  return {
    ...store,
    withStoredSettings: (settings: unknown) => store.withStoredSettings(settings, ''),
    readStoredSettings: () => ({}),
    writeStoredSetting: vi.fn(),
    writeStoredImagegenSettings: vi.fn(),
  }
})

import { apply } from '../src/index.ts'
import { createDoubaoAdapter } from '../src/doubao-adapter.ts'
import { startDoubaoAutoCheckin } from '../src/doubao-checkin.ts'
import { registerDoubaoGatewayAuthRoute } from '../src/doubao-gateway-auth-route.ts'
import * as statusRoutes from '../src/doubao-status.ts'

function makeContext() {
  const settingsConfigure = vi.fn(() => () => {})
  const injected: string[][] = []
  const llm = {
    registerAdapter: vi.fn(() => () => {}),
    registerConfigurableProviders: vi.fn(() => () => {}),
    registerModelDiscovery: vi.fn(() => () => {}),
  }
  const ctx = {
    llm,
    logger: { error: vi.fn() },
    get: vi.fn(() => undefined),
    inject: vi.fn((deps: string[], callback: (child: unknown) => void) => {
      injected.push(deps)
      if (deps.includes('settings')) {
        callback({
          settings: { configure: settingsConfigure },
          effect: (fn: () => unknown) => fn(),
        })
      } else if (deps.includes('webServer')) {
        callback({ webServer: {}, effect: vi.fn() })
      } else if (deps.includes('configEditor')) {
        callback({ configEditor: { entries: () => [] } })
      }
    }),
    on: vi.fn(),
    effect: vi.fn(),
    fiber: { entry: { options: { id: 'dsh-connect-doubao-plus' } } },
  }
  return { ctx, settingsConfigure, injected, llm }
}

describe('provider registration isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('keeps settings, routes and check-in alive when the adapter cannot be built', () => {
    const { ctx, settingsConfigure, injected, llm } = makeContext()

    expect(() => apply(ctx as never, {})).not.toThrow()

    expect(createDoubaoAdapter).toHaveBeenCalledTimes(1)
    expect(llm.registerAdapter).not.toHaveBeenCalled()
    expect(llm.registerConfigurableProviders).not.toHaveBeenCalled()
    // CodeRabbit round 26: the model catalog must not be published when the
    // adapter registration failed — the picker would list adapter-less models.
    expect(llm.registerModelDiscovery).not.toHaveBeenCalled()
    expect(ctx.logger.error).toHaveBeenCalledWith(
      'dsh-connect-doubao-plus: provider registration failed',
      expect.any(Error),
    )

    expect(settingsConfigure).toHaveBeenCalledTimes(1)
    expect(ctx.on).toHaveBeenCalledWith('loader/volatile-update', expect.any(Function))
    expect(injected.map((deps) => deps[0])).toEqual(expect.arrayContaining(['settings', 'webServer']))

    expect(startDoubaoAutoCheckin).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoQuotaRoute).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoCatalogRoute).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoSaveRoute).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoAuthRoute).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoCliRoute).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoStatsRoute).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoCheckinRoute).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoActivityRoute).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoImagegenRoute).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoAboutImageRoute).toHaveBeenCalledTimes(1)
    expect(registerDoubaoGatewayAuthRoute).toHaveBeenCalledTimes(1)
  })

  it('rolls back a partial provider registration and still keeps the rest alive', () => {
    const { ctx, settingsConfigure, llm } = makeContext()
    const invalidate = vi.fn()
    const releaseAdapter = vi.fn()
    vi.mocked(createDoubaoAdapter).mockImplementationOnce(() => ({
      adapter: {} as never,
      invalidate,
      setEnabledModelIds: vi.fn(),
    }))
    llm.registerAdapter.mockReturnValueOnce(releaseAdapter)
    llm.registerConfigurableProviders.mockImplementationOnce(() => {
      throw new Error('directory registration failed')
    })

    expect(() => apply(ctx as never, {})).not.toThrow()

    expect(releaseAdapter).toHaveBeenCalledTimes(1)
    expect(invalidate).not.toHaveBeenCalled()
    // CodeRabbit round 26: the partial registration rolled back (adapterRelease
    // reset to undefined), so the model catalog must not be published either —
    // otherwise the picker would list models with no adapter behind them.
    expect(llm.registerModelDiscovery).not.toHaveBeenCalled()
    expect(ctx.logger.error).toHaveBeenCalledWith(
      'dsh-connect-doubao-plus: provider registration failed',
      expect.any(Error),
    )
    expect(settingsConfigure).toHaveBeenCalledTimes(1)
    expect(startDoubaoAutoCheckin).toHaveBeenCalledTimes(1)
    expect(statusRoutes.registerDoubaoQuotaRoute).toHaveBeenCalledTimes(1)
    expect(registerDoubaoGatewayAuthRoute).toHaveBeenCalledTimes(1)
  })
})
