/**
 * Runtime background detection for the card's text colours.
 *
 * The settings host decides the panel's own background (dark or light theme,
 * and users can change it). The card's stylesheet ships a dark palette because
 * that is what the host renders by default, but a light host would leave light
 * text on a light panel. Instead of guessing from the host's class names, this
 * module MEASURES what is actually behind the card and tags the root with
 * `data-dbq-theme="light" | "dark"`; the stylesheet's override layer repaints
 * the text, surfaces and borders for the light case.
 *
 * How the background is found: walk up from the card through ancestors until a
 * non-transparent `background-color` appears (an element with `alpha = 0`
 * contributes nothing), then blend the chain and compute relative luminance.
 * The 0.55 crossover matches how the eye reads contrast on translucent glass —
 * a mostly-transparent dark layer over white still reads as light.
 *
 * Re-measured when the host swaps theme classes, when the OS colour scheme
 * changes, and on the card's own resize (layout changes can move it under a
 * different surface).
 *
 * @module dsh-connect-doubao-plus/client-theme
 */

export type CardTheme = 'light' | 'dark'

/** Luminance crossover: below = light background, above = dark. */
const LIGHT_CUTOFF = 0.55

export interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

/** Parse `rgb()` / `rgba()` / `transparent`; anything unparseable is opaque black. */
export function parseCssColor(value: string): Rgba | null {
  const text = value.trim().toLowerCase()
  if (text === '' || text === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  const rgba = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/.exec(text)
  if (rgba !== null) {
    const alpha = rgba[4] === undefined ? 1 : rgba[4].endsWith('%')
      ? Number(rgba[4].slice(0, -1)) / 100
      : Number(rgba[4])
    return { r: Number(rgba[1]), g: Number(rgba[2]), b: Number(rgba[3]), a: Number.isFinite(alpha) ? alpha : 1 }
  }
  const hex = /^#([0-9a-f]{3,8})$/.exec(text)
  if (hex !== null) {
    const body = hex[1] as string
    // `#abc` means every character doubled (#aabbcc). Branch on the WHOLE body
    // length first: testing the length of an already-sliced pair would never
    // see the 3-char form and would read "ab" as the red channel.
    if (body.length === 3 || body.length === 4) {
      const chars = body.split('')
      const at = (index: number): string => chars[index] ?? '0'
      return {
        r: Number.parseInt(at(0) + at(0), 16),
        g: Number.parseInt(at(1) + at(1), 16),
        b: Number.parseInt(at(2) + at(2), 16),
        a: body.length === 4 ? Number.parseInt(at(3) + at(3), 16) / 255 : 1,
      }
    }
    return {
      r: Number.parseInt(body.slice(0, 2), 16),
      g: Number.parseInt(body.slice(2, 4), 16),
      b: Number.parseInt(body.slice(4, 6), 16),
      a: body.length === 8 ? Number.parseInt(body.slice(6, 8), 16) / 255 : 1,
    }
  }
  return null
}

/** Relative luminance per WCAG (sRGB, gamma-expanded). */
export function luminanceOf({ r, g, b }: Rgba): number {
  const channel = (value: number): number => {
    const c = value / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/**
 * Effective background behind `el`: the first opaque-ish ancestor colour,
 * blended over whatever is behind it, defaulting to white when nothing paints.
 */
export function effectiveBackground(el: HTMLElement): Rgba {
  const layers: Rgba[] = []
  let node: HTMLElement | null = el
  while (node !== null) {
    const style = window.getComputedStyle(node)
    const color = parseCssColor(style.backgroundColor)
    if (color !== null && color.a > 0) layers.push(color)
    if (color !== null && color.a >= 0.99) break
    node = node.parentElement
  }
  // Blend from the deepest layer outward (source-over).
  let base: Rgba = { r: 255, g: 255, b: 255, a: 1 }
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i] as Rgba
    const alpha = layer.a + base.a * (1 - layer.a)
    if (alpha <= 0) continue
    base = {
      r: (layer.r * layer.a + base.r * base.a * (1 - layer.a)) / alpha,
      g: (layer.g * layer.a + base.g * base.a * (1 - layer.a)) / alpha,
      b: (layer.b * layer.a + base.b * base.a * (1 - layer.a)) / alpha,
      a: alpha,
    }
  }
  return base
}

/** Which palette the card should use for the given element. */
export function themeFor(el: HTMLElement): CardTheme {
  try {
    return luminanceOf(effectiveBackground(el)) < LIGHT_CUTOFF ? 'dark' : 'light'
  } catch {
    // No DOM (tests / SSR): keep the shipped dark palette.
    return 'dark'
  }
}

/** Tag an element (and optionally its portalled children) with the theme. */
export function applyCardTheme(el: HTMLElement | null | undefined): CardTheme {
  if (el === null || el === undefined) return 'dark'
  const theme = themeFor(el)
  if (el.getAttribute('data-dbq-theme') !== theme) {
    el.setAttribute('data-dbq-theme', theme)
  }
  return theme
}

/**
 * Keep `el` tagged as the host changes underneath it. Returns a disposer.
 *
 * Three signals, because any one alone misses a case: the host may swap a class
 * on `<html>`/`<body>`, the OS scheme may change, or the panel may be re-laid
 * out into a different surface without any of those.
 */
export function observeCardTheme(el: HTMLElement): () => void {
  applyCardTheme(el)
  if (typeof window === 'undefined' || typeof MutationObserver === 'undefined') {
    return () => {}
  }
  let frame = 0
  const schedule = (): void => {
    if (frame !== 0) return
    frame = window.requestAnimationFrame(() => {
      frame = 0
      applyCardTheme(el)
    })
  }
  const observer = new MutationObserver(schedule)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'data-theme', 'color-scheme'],
    subtree: false,
  })
  if (document.body !== null) {
    observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
  }
  const media = window.matchMedia?.('(prefers-color-scheme: light)')
  media?.addEventListener?.('change', schedule)
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
  resize?.observe(el)
  return () => {
    if (frame !== 0) window.cancelAnimationFrame(frame)
    observer.disconnect()
    media?.removeEventListener?.('change', schedule)
    resize?.disconnect()
  }
}
