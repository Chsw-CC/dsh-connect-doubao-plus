/**
 * The account pool's 「扫码登录新账号」 button (DoubaoAccountsSection).
 *
 * The pool previously had no way to add ANOTHER account: 「重新登录」 renews
 * the active one. This pins the visible entry point and that it posts the
 * dedicated add-account action (not the normal login action) and reports the
 * added label.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
let stateCursor = 0
let effectCursor = 0
let effectQueue: Array<() => unknown> = []
const ranMountEffects = new Set<number>()

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = stateCursor++
      if (stateHooks[idx] === undefined) {
        const slot = {
          value: typeof initial === 'function' ? (initial as () => unknown)() : initial,
          setter: (next: unknown) => {
            slot.value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(slot.value) : next
          },
        }
        stateHooks[idx] = slot
      }
      return [stateHooks[idx]!.value, stateHooks[idx]!.setter]
    },
    useEffect: (fn: () => unknown, deps?: unknown[]) => {
      const idx = effectCursor++
      if (deps === undefined || deps.length > 0 || !ranMountEffects.has(idx)) {
        ranMountEffects.add(idx)
        effectQueue.push(fn)
      }
    },
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(fn: () => T) => fn(),
    useRef: (initial: unknown) => ({ current: initial }),
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
})
vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

import { DoubaoAccountsSection } from '../src/client/DoubaoAccountsSection.tsx'
import { DOUBAO_ACCOUNTS_PATH, DOUBAO_ACTIVITY_PATH, DOUBAO_AUTH_PATH, DOUBAO_QUOTA_PATH } from '../src/client/contract.ts'
import { translator, zh } from '../src/client/locales.ts'

interface Element { type: unknown; props: Record<string, unknown> }

function inspect(node: unknown): { texts: string[]; elements: Element[] } {
  const texts: string[] = []
  const elements: Element[] = []
  const walk = (item: unknown): void => {
    if (item === null || item === undefined || typeof item === 'boolean') return
    if (typeof item === 'string' || typeof item === 'number') { texts.push(String(item)); return }
    if (Array.isArray(item)) { for (const child of item) walk(child); return }
    if (typeof item === 'object') {
      const el = item as { type?: unknown; props?: Record<string, unknown> }
      if (typeof el.type === 'function') { walk((el.type as (p: unknown) => unknown)(el.props ?? {})); return }
      if (el.type !== undefined && el.props !== undefined) elements.push({ type: el.type, props: el.props })
      if (el.props?.children !== undefined) walk(el.props.children)
    }
  }
  walk(node)
  return { texts, elements }
}

const t = translator(zh)

function renderAccounts() {
  stateCursor = 0
  effectCursor = 0
  return inspect(DoubaoAccountsSection({ t, canWrite: true }))
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

const accountsView = {
  ok: true,
  accounts: [
    { id: 'a', label: 'Alice', nickname: null, userId: null, createdAt: 1, source: 'browser', active: true, inPool: true, signedIn: true, quota: null },
  ],
  activeAccountId: 'a',
  autoSwitch: false,
  poolIds: ['a'],
  error: null,
}

beforeEach(() => {
  stateHooks.length = 0
  stateCursor = 0
  effectCursor = 0
  effectQueue = []
  ranMountEffects.clear()
  vi.stubGlobal('document', {
    visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {},
    createElement: () => ({}), getElementById: () => null, head: { appendChild: () => {} },
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('account pool QR add button', () => {
  it('shows the scan-to-add button and posts action add-account', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: String(init?.method ?? 'GET'), body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) })
      if (url === DOUBAO_QUOTA_PATH) return jsonRes({ ok: true })
      if (url === DOUBAO_ACCOUNTS_PATH) return jsonRes(accountsView)
      if (url.startsWith(DOUBAO_ACTIVITY_PATH)) return jsonRes({ entries: [] })
      if (url === DOUBAO_AUTH_PATH) {
        return jsonRes({ ok: true, signedIn: true, expiresAt: null, daysLeft: null, detail: null, added: { ok: true, id: 'b', label: 'Bob', created: true } })
      }
      return jsonRes({}, 404)
    }))

    const first = renderAccounts()
    for (const effect of effectQueue.splice(0)) effect()
    await vi.waitFor(() => expect(renderAccounts().texts.join(' ')).toContain('1 个账号'))

    const button = renderAccounts().elements.find(el => el.type === 'button' && el.props.children === '扫码登录新账号')
    expect(button).toBeDefined()
    ;(button!.props.onClick as () => void)()

    await vi.waitFor(() => expect(renderAccounts().texts.join(' ')).toContain('已加入号池：Bob'))
    const post = calls.find(call => call.url === DOUBAO_AUTH_PATH)
    expect(post?.method).toBe('POST')
    expect(post?.body).toEqual({ action: 'add-account' })
  })

  it('announces the waiting state while the scan is in flight', async () => {
    let resolveScan!: (value: Response) => void
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input)
      if (url === DOUBAO_QUOTA_PATH) return jsonRes({ ok: true })
      if (url === DOUBAO_ACCOUNTS_PATH) return jsonRes(accountsView)
      if (url.startsWith(DOUBAO_ACTIVITY_PATH)) return jsonRes({ entries: [] })
      if (url === DOUBAO_AUTH_PATH) return await new Promise<Response>(resolve => { resolveScan = resolve })
      return jsonRes({}, 404)
    }))
    renderAccounts()
    for (const effect of effectQueue.splice(0)) effect()
    await vi.waitFor(() => expect(renderAccounts().texts.join(' ')).toContain('1 个账号'))
    const button = renderAccounts().elements.find(el => el.type === 'button' && el.props.children === '扫码登录新账号')
    const pending = (button!.props.onClick as () => Promise<void>)()
    await vi.waitFor(() => expect(renderAccounts().texts.join(' ')).toContain('等待扫码…'))
    resolveScan(jsonRes({ ok: true, signedIn: true, expiresAt: null, daysLeft: null, detail: null, added: { ok: true, id: 'b', label: 'Bob', created: true } }))
    await pending
  })
})
