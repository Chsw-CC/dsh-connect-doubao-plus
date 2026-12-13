import { Context } from '@deepseek-ai/cordis'
import { updateVolatile } from '@deepseek-ai/cosmokit'
import { LlmRuntime } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import plugin, { Config, createDoubaoAdapter, DOUBAO_MODELS, DOUBAO_PROVIDER } from '../src/index.ts'
import { withStoredSettings } from '../src/doubao-store.ts'
import { createDoubaoShim } from '../src/doubao-shim.ts'

// Keep the actual settings merger, Cordis, LLM registry and pi-ai adapter. No account, disk or Doubao traffic.
vi.mock('../src/doubao-store.ts', async importOriginal => {
  const store = await importOriginal<typeof import('../src/doubao-store.ts')>()
  return {
    ...store,
    withStoredSettings: (settings: unknown) => store.withStoredSettings(settings, ''),
    readStoredSettings: () => ({}),
    writeStoredSetting: () => { throw new Error('unexpected settings write') },
  }
})
vi.mock('../src/doubao-accounts.ts', () => ({ installAccountProvider: vi.fn() }))
vi.mock('../src/doubao-stats.ts', () => ({ DoubaoStatsTracker: class {} }))
vi.mock('../src/doubao-quota.ts', () => ({ fetchQuota: vi.fn() }))
vi.mock('../src/doubao-discovery.ts', () => ({
  liveModels: () => DOUBAO_MODELS,
  refreshDiscovery: async () => DOUBAO_MODELS,
}))
vi.mock('../src/doubao-shim.ts', () => ({
  pruneImageCache: async () => {},
  createDoubaoShim: vi.fn(() => ({
    baseUrlSync: () => 'http://127.0.0.1:54321',
    token: () => 'test',
    close: vi.fn(async () => {}),
  })),
}))

describe('DSH runtime integration', () => {
  it('reads the same values from schemastery references and plain settings', () => {
    const raw = { enabledModelIds: ['3'], toolEmulation: false, autoCheckin: true, profileDir: 'fixture',
      projectId: '42', projectName: 'test', imagegenPort: 3210, imagegenToken: 'fixture' }
    expect(withStoredSettings(Config(raw))).toEqual(raw)
    expect(withStoredSettings(raw)).toEqual(raw)
    expect(withStoredSettings(Config()).enabledModelIds).toBeUndefined()
  })

  it('updates the model picker, preserves an empty selection and restores all models', async () => {
    const shim = createDoubaoShim({})
    const { adapter, setEnabledModelIds } = createDoubaoAdapter({ shim })
    const ids = async () => (await adapter.listModels(DOUBAO_PROVIDER)).map(model => model.id)
    const all = DOUBAO_MODELS.map(model => model.id)
    expect(await ids()).toEqual(all)
    setEnabledModelIds([])
    expect(await ids()).toEqual([])
    setEnabledModelIds(undefined)
    expect(await ids()).toEqual(all)
    setEnabledModelIds(['3'])
    expect(await ids()).toEqual(['3'])
  })

  it('prices images for a vision model and keeps a text-only model usable', () => {
    const { adapter } = createDoubaoAdapter({ shim: createDoubaoShim({}) })
    expect(adapter.imageRequestPricing(DOUBAO_PROVIDER, '0')).toBeDefined()
    const target = adapter.imageRequestTarget(DOUBAO_PROVIDER, '0', { width: 32, height: 32 })
    expect(target.maxImageBytes).toBeGreaterThan(0)
    expect(adapter.imageRequestPricing(DOUBAO_PROVIDER, 'seed-lite-7b')).toBeDefined()
  })

  it('registers, prepares and unloads the provider with no automatic turn replay', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      const llm = ctx.get('llm')!
      let current!: ReturnType<typeof Config>
      const observed = { ...plugin, apply(ctx, settings) { current = settings; return plugin.apply(ctx, settings) } }
      const fiber = await ctx.plugin(observed, { enabledModelIds: ['3'], toolEmulation: false })
      const models = async () => (await llm.listModels(DOUBAO_PROVIDER)).map(model => model.id)
      expect(fiber.runtime?.Config).toBe(Config)
      expect(await models()).toEqual(['3'])
      expect(vi.mocked(createDoubaoShim).mock.calls.at(-1)?.[0].toolEmulation()).toBe(false)
      expect((await llm.discoverModels(plugin.name, { provider: DOUBAO_PROVIDER })).map(m => m.id)).toEqual(['3'])
      const call = await llm.prepareCall({ provider: DOUBAO_PROVIDER, model: '3' })
      expect(call.config.model).toBe('3')
      expect(llm.providerRetryPolicy(DOUBAO_PROVIDER)?.maxRetries).toBe(0)
      const next = Config({ enabledModelIds: ['0'], toolEmulation: true })
      updateVolatile(current.enabledModelIds, next.enabledModelIds)
      updateVolatile(current.toolEmulation, next.toolEmulation)
      fiber.ctx.emit('loader/volatile-update', [['toolEmulation'], ['enabledModelIds']])
      expect(await models()).toEqual(['0'])
      expect(vi.mocked(createDoubaoShim).mock.calls.at(-1)?.[0].toolEmulation()).toBe(true)
      await fiber.dispose()
      expect(llm.listProviders()).toEqual([])
      expect(llm.listConfigurableProviders()).toEqual([])
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
