/**
 * The About tab as the browser renders it.
 *
 * A static page still has three things that can silently break: the QR `src`
 * pointing at a route the plugin does not serve, the group number drifting from
 * the README, and the tab never becoming reachable because the card kept
 * rendering the overview. The first two are asserted against the CONTRACT the
 * route actually registers, not against a copy of the string.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
let stateCursor = 0
const effectQueue: Array<() => unknown> = []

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
            slot.value = typeof next === 'function'
              ? (next as (prev: unknown) => unknown)(slot.value)
              : next
          },
        }
        stateHooks[idx] = slot
      }
      return [stateHooks[idx]!.value, stateHooks[idx]!.setter]
    },
    useEffect: (fn: () => unknown) => { effectQueue.push(fn) },
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(fn: () => T) => fn(),
    useRef: (initial: unknown) => ({ current: initial }),
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
})

vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

import { DoubaoAboutSection } from '../src/client/DoubaoAboutSection.tsx'
import {
  DOUBAO_QQ_GROUP_IMAGE_PATH,
  DOUBAO_QQ_GROUP_URL,
  DOUBAO_REPO_ISSUES_URL,
  DOUBAO_REPO_STAR_URL,
  DOUBAO_REPO_URL,
} from '../src/client/contract.ts'
import { DOUBAO_QQ_GROUP_IMAGE_PATH as ROUTE_IMAGE_PATH } from '../src/doubao-status.ts'
import { translator, zh } from '../src/client/locales.ts'

interface Element { type: unknown; props: Record<string, unknown> }

function inspect(node: unknown): { texts: string[]; elements: Element[] } {
  const texts: string[] = []
  const elements: Element[] = []
  const walk = (item: unknown): void => {
    if (item === null || item === undefined || typeof item === 'boolean') return
    if (typeof item === 'string' || typeof item === 'number') { texts.push(String(item)); return }
    if (Array.isArray(item)) { for (const child of item) walk(child); return }
    if (typeof item !== 'object') return
    const el = item as { type?: unknown; props?: Record<string, unknown> }
    if (typeof el.type === 'function') {
      walk((el.type as (p: unknown) => unknown)(el.props ?? {}))
      return
    }
    if (el.type !== undefined && el.props !== undefined) elements.push({ type: el.type, props: el.props })
    if (el.props?.children !== undefined) walk(el.props.children)
  }
  walk(node)
  return { texts, elements }
}

function render(version?: string) {
  stateCursor = 0
  effectQueue.length = 0
  return inspect(DoubaoAboutSection({
    t: translator(zh),
    ...(version === undefined ? {} : { version }),
  }))
}

/**
 * Render the whole card through the SAME hook slots.
 *
 * Reusing the slots is what makes a second render observe the state the first
 * one set — without this, an assertion about "after the click" would inspect a
 * brand-new component that never saw the event.
 */
function renderCard(
  component: (props: { t: ReturnType<typeof translator>; version?: string }) => unknown,
  extra: { version?: string } = {},
) {
  stateCursor = 0
  return inspect(component({
    t: translator(zh),
    ...(extra.version === undefined ? {} : { version: extra.version }),
  }))
}

beforeEach(() => {
  stateHooks.length = 0
  stateCursor = 0
  effectQueue.length = 0
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('About section', () => {
  it('prints the group number and links the repository', () => {
    const { texts, elements } = render('1.6.1')
    expect(texts).toContain('1109770369')
    // Rendered through the locale template, so the chip reads "版本 1.6.1".
    expect(texts.some(text => text.includes('1.6.1'))).toBe(true)
    const hrefs = elements.filter(el => el.type === 'a').map(el => el.props.href)
    expect(hrefs).toContain(DOUBAO_REPO_STAR_URL)
    expect(hrefs).toContain(DOUBAO_REPO_URL)
    expect(hrefs).toContain(DOUBAO_REPO_ISSUES_URL)
    // The star link must open in a new tab with `noreferrer`, or the settings
    // page navigates away from the host UI.
    const star = elements.find(el => el.type === 'a' && el.props.href === DOUBAO_REPO_STAR_URL)
    expect(star?.props.target).toBe('_blank')
    expect(String(star?.props.rel)).toContain('noreferrer')
  })

  it('points the QR image at the route the plugin actually registers', () => {
    const { elements } = render()
    const image = elements.find(el => el.type === 'img')
    expect(image?.props.src).toBe(DOUBAO_QQ_GROUP_IMAGE_PATH)
    // The browser bundle and the server module each hold this path (the bundle
    // may not import server code), so pin them to the same value.
    expect(DOUBAO_QQ_GROUP_IMAGE_PATH).toBe(ROUTE_IMAGE_PATH)
    expect(String(image?.props.alt)).toContain('1109770369')
  })

  it('makes the group reachable by a click, not only by scanning', () => {
    const { elements } = render()
    // A desktop user cannot scan a code on their own screen, so the number, the
    // QR and the explicit button must all lead to the invite link.
    const joinLinks = elements.filter(el => el.type === 'a' && el.props.href === DOUBAO_QQ_GROUP_URL)
    expect(joinLinks.length).toBeGreaterThanOrEqual(2)
    for (const link of joinLinks) {
      expect(link.props.target).toBe('_blank')
      expect(String(link.props.rel)).toContain('noreferrer')
    }
    // The QR image must be wrapped in one of them.
    const qrLink = joinLinks.find(link => link.props.className === 'dbq-about-qr-link')
    expect(qrLink).toBeDefined()
  })

  it('falls back to the plain group number when the image fails', () => {
    const { elements } = render()
    const image = elements.find(el => el.type === 'img')
    const onError = image?.props.onError as (() => void) | undefined
    expect(typeof onError).toBe('function')
    // Simulate the load failure the fallback exists for.
    onError?.()
    // Re-render through the same hook slots: calling the component directly
    // would allocate fresh state and never see the failure it just recorded.
    const after = render()
    expect(after.elements.some(el => el.type === 'img')).toBe(false)
    // Assert the FALLBACK NODE, not merely "the number appears somewhere": the
    // number is printed unconditionally beside the QR, so a text search would
    // still pass if the fallback were deleted.
    const fallback = after.elements.find(
      el => typeof el.props.className === 'string'
        && (el.props.className as string).includes('dbq-about-qr-fallback'),
    )
    expect(fallback).toBeDefined()
    expect(fallback?.props.children).toBe(
      zh['about.group.qrFailed'].replace('{number}', '1109770369'),
    )
    // Even the failure path must still be a way in.
    expect(fallback?.type).toBe('a')
    expect(fallback?.props.href).toBe(DOUBAO_QQ_GROUP_URL)
  })

  it('omits the version chip when the host does not supply one', () => {
    const { texts } = render()
    expect(texts.some(text => text.startsWith('版本 '))).toBe(false)
  })
})

describe('card tab strip', () => {
  it('keeps both panels mounted and hides the inactive one', async () => {
    const { DoubaoQuotaCard } = await import('../src/client/DoubaoQuotaCard.tsx')
    const { elements } = renderCard(DoubaoQuotaCard, { version: '9.9.9' })
    const panels = elements.filter(
      el => el.props.role === 'tabpanel',
    )
    // Both present: the imagegen / accounts drafts live inside the overview
    // subtree, so unmounting it discarded unsaved edits.
    expect(panels.map(el => el.props.id).sort()).toEqual(['dbq-panel-about', 'dbq-panel-overview'])
    const overview = panels.find(el => el.props.id === 'dbq-panel-overview')
    const about = panels.find(el => el.props.id === 'dbq-panel-about')
    expect(overview?.props.hidden).toBe(false)
    expect(about?.props.hidden).toBe(true)
  })

  it('exposes exactly one Tab stop and moves selection with the arrow keys', async () => {
    const { DoubaoQuotaCard } = await import('../src/client/DoubaoQuotaCard.tsx')
    const { elements } = renderCard(DoubaoQuotaCard)
    const tabs = elements.filter(el => el.props.role === 'tab')
    expect(tabs).toHaveLength(2)
    // Roving tabIndex: a tablist is ONE Tab stop, so the inactive tab must be -1
    // or a keyboard user has to tab through every tab to leave the strip.
    expect(tabs.map(el => el.props.tabIndex)).toEqual([0, -1])
    expect(tabs[0]?.props['aria-selected']).toBe(true)

    const onKeyDown = tabs[0]?.props.onKeyDown as ((event: unknown) => void) | undefined
    expect(typeof onKeyDown).toBe('function')
    let prevented = false
    onKeyDown?.({ key: 'ArrowRight', preventDefault: () => { prevented = true } })
    expect(prevented).toBe(true)
    // Selection follows focus: the About panel is now the visible one.
    const panels = renderCard(DoubaoQuotaCard).elements.filter(el => el.props.role === 'tabpanel')
    expect(panels.find(el => el.props.id === 'dbq-panel-about')?.props.hidden).toBe(false)
  })
})

describe('desktop bridge switch in the card', () => {
  it('renders the switch with the state the route reported', async () => {
    const { DoubaoDesktopSection } = await import('../src/client/DoubaoDesktopSection.tsx')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true, enabled: true, available: true,
      appPath: 'C:/Doubao/Doubao.exe', envOverride: null,
    }), { status: 200, headers: { 'content-type': 'application/json' } })))

    // Before the GET resolves there is nothing to show: an empty titled block
    // would be worse than no block at all.
    expect(DoubaoDesktopSection({ t: translator(zh) })).toBeNull()

    renderCard(DoubaoDesktopSection)
    for (const effect of effectQueue.splice(0)) effect()
    await vi.waitFor(() => {
      expect(renderCard(DoubaoDesktopSection).texts.join(' ')).toContain('C:/Doubao/Doubao.exe')
    })
    const { elements, texts } = renderCard(DoubaoDesktopSection)
    // The checkbox reflects the ROUTE's value, not a local default: a component
    // that invented its own state would read "off" while requests went through
    // the desktop client.
    const box = elements.find(el => el.type === 'input' && el.props.type === 'checkbox')
    expect(box?.props.checked).toBe(true)
    expect(texts.join(' ')).toContain('已开启')
    // Text-only and the first-run hint only make sense while it is on.
    expect(texts.join(' ')).toContain('只接收文本')
  })

  it('disables the switch and explains an environment override', async () => {
    const { DoubaoDesktopSection } = await import('../src/client/DoubaoDesktopSection.tsx')
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true, enabled: false, available: true,
      appPath: 'C:/Doubao/Doubao.exe', envOverride: 'off',
    }), { status: 200, headers: { 'content-type': 'application/json' } })))
    renderCard(DoubaoDesktopSection)
    for (const effect of effectQueue.splice(0)) effect()
    await vi.waitFor(() => {
      expect(renderCard(DoubaoDesktopSection).texts.join(' ')).toContain('DSH_DOUBAO_DESKTOP_BRIDGE=0')
    })
    const { elements } = renderCard(DoubaoDesktopSection)
    const box = elements.find(el => el.type === 'input' && el.props.type === 'checkbox')
    // A toggle that cannot take effect must not look operable.
    expect(box?.props.disabled).toBe(true)
  })
})
