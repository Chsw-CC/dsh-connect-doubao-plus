/**
 * Persisted HTTP menu.
 *
 * The menu refresh is one authenticated round-trip and it used to run on every
 * cold start (DSH restart, probe, doctor) even though the menu changes a few
 * times a day. These tests pin the disk contract: fresh entries survive a
 * process restart, stale ones do not, and a corrupt file degrades to "no cache"
 * instead of an empty model picker.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DISCOVERY_TTL_MS,
  httpCachePath,
  invalidateDiscovery,
  refreshDiscovery,
  isMenuTaskModel,
  readHttpCache,
  writeHttpCache,
  type DiscoveredEntry,
} from '../src/doubao-discovery.ts'

const ENTRIES: DiscoveredEntry[] = [
  { key: '0', name: '豆包 快速', taskOnly: false },
  {
    key: 'person-deepseek-v4-1-flash-261017',
    name: 'DeepSeek V4.1 Flash',
    taskOnly: true,
    mode: '3',
    rate: { text: '0.65x', kind: 'ratio' },
    reasoningOptions: [{ level: 3, name: '低' }, { level: 5, name: '高' }],
  },
]

vi.mock('../src/doubao-auth.ts', async (importOriginal) => {
  const auth = await importOriginal<typeof import('../src/doubao-auth.ts')>()
  return { ...auth, loadDoubaoCredentials: () => ({ ok: true, header: 'sessionid=test', pairs: new Map() }) }
})

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'doubao-menu-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  invalidateDiscovery()
})
afterEach(() => {
  invalidateDiscovery()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function menuResponse(key: string): Response {
  return Response.json({ data: { entry_list: [{
    active_switch_conf: { menu_conf: { item_list: [{ model_item_key: key, name: 'Test model' }] } },
  }] } })
}

describe('http menu cache', () => {
  it('coalesces forced reads and publishes only the newest menu', async () => {
    const old = Promise.withResolvers<Response>()
    const fresh = Promise.withResolvers<Response>()
    const fetchMenu = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    vi.stubGlobal('fetch', fetchMenu)

    const polling = refreshDiscovery()
    await Promise.resolve()
    const refreshed = Promise.all([refreshDiscovery({ force: true }), refreshDiscovery({ force: true })])
    fresh.resolve(menuResponse('fresh-model'))
    await refreshed
    old.resolve(menuResponse('old-model'))

    expect((await polling).map(model => model.id)).toContain('fresh-model')
    expect(fetchMenu).toHaveBeenCalledTimes(2)
    expect(readHttpCache()?.entries.map(entry => entry.key)).toEqual(['fresh-model'])
  })

  it('discards an outstanding result when the session invalidates discovery', async () => {
    const old = Promise.withResolvers<Response>()
    const fetchMenu = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce(menuResponse('current-model'))
    vi.stubGlobal('fetch', fetchMenu)

    const pending = refreshDiscovery({ force: true })
    await Promise.resolve()
    invalidateDiscovery()
    await refreshDiscovery({ force: true })
    old.resolve(menuResponse('removed-model'))
    await pending

    expect(readHttpCache()?.entries.map(entry => entry.key)).toEqual(['current-model'])
  })

  it('round-trips the menu and its per-model metadata', () => {
    const now = Date.UTC(2026, 10, 29, 9, 0, 0)
    writeHttpCache(ENTRIES, now)
    const read = readHttpCache(now + 60_000)
    expect(read?.fetchedAt).toBe(now)
    expect(read?.entries.map(entry => entry.key)).toEqual(ENTRIES.map(entry => entry.key))
    expect(read?.entries[1]).toMatchObject({
      name: 'DeepSeek V4.1 Flash',
      taskOnly: true,
      mode: '3',
      rate: { text: '0.65x', kind: 'ratio' },
    })
    expect(read?.entries[1]?.reasoningOptions).toHaveLength(2)
  })

  it('ignores a menu older than the TTL', () => {
    const now = Date.now()
    writeHttpCache(ENTRIES, now)
    expect(readHttpCache(now + DISCOVERY_TTL_MS + 1)).toBeUndefined()
  })

  it('ignores a clock that went backwards by more than a minute', () => {
    const now = Date.now()
    writeHttpCache(ENTRIES, now + 5 * 60_000)
    expect(readHttpCache(now)).toBeUndefined()
  })

  it('routes a third-party menu model as 工作模式 without a refresh', () => {
    // The shim asks on every request; a cold process must not answer "chat"
    // for a model the menu files under default_mode "3".
    writeHttpCache(ENTRIES)
    expect(isMenuTaskModel('person-deepseek-v4-1-flash-261017')).toBe(true)
    expect(isMenuTaskModel('0')).toBe(false)
    expect(isMenuTaskModel(undefined)).toBe(false)
  })

  it('degrades to no cache on garbage instead of an empty picker', () => {
    mkdirSync(join(home, '.dsh'), { recursive: true })
    writeFileSync(httpCachePath(), '{not json')
    expect(readHttpCache()).toBeUndefined()
    writeFileSync(httpCachePath(), JSON.stringify({ fetchedAt: Date.now(), entries: [{ key: 'bad key!', name: '' }] }))
    expect(readHttpCache()).toBeUndefined()
  })
})
