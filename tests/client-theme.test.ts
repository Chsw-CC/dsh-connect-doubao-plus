/**
 * Unit tests for the card's background-luminance theme detection.
 *
 * The suite runs in a plain node environment (no jsdom), so the DOM-facing
 * functions are exercised against a minimal fake element tree rather than a
 * real document.
 */
import { afterEach, describe, expect, it } from 'vitest'

import {
  applyCardTheme,
  effectiveBackground,
  luminanceOf,
  parseCssColor,
  themeFor,
  type Rgba,
} from '../src/client/theme.ts'

/** Build a fake ancestor chain whose deepest node paints `background`. */
function fakeElement(background: string, ancestors: string[] = []): HTMLElement {
  const chain: Array<{ style: { backgroundColor: string }; parentElement: unknown }> = []
  for (const value of [background, ...ancestors]) {
    chain.push({ style: { backgroundColor: value }, parentElement: null })
  }
  for (let i = 0; i < chain.length - 1; i += 1) {
    chain[i]!.parentElement = chain[i + 1] as never
  }
  const styles = new Map(chain.map((node) => [node, node.style.backgroundColor]))
  const getComputedStyle = (node: unknown): { backgroundColor: string } => ({
    backgroundColor: styles.get(node as never) ?? 'rgba(0, 0, 0, 0)',
  })
  ;(globalThis as { window?: unknown }).window = { getComputedStyle }
  return chain[0] as unknown as HTMLElement
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

describe('parseCssColor', () => {
  it('reads rgb(), rgba(), hex3, hex6 and transparent', () => {
    expect(parseCssColor('rgb(10, 20, 30)')).toEqual({ r: 10, g: 20, b: 30, a: 1 })
    expect(parseCssColor('rgba(10, 20, 30, 0.5)')).toEqual({ r: 10, g: 20, b: 30, a: 0.5 })
    expect(parseCssColor('#0a141e')).toEqual({ r: 10, g: 20, b: 30, a: 1 })
    // #abc doubles every character: #aabbcc.
    expect(parseCssColor('#abc')).toEqual({ r: 170, g: 187, b: 204, a: 1 })
    expect(parseCssColor('transparent')).toEqual({ r: 0, g: 0, b: 0, a: 0 })
    expect(parseCssColor('not a colour')).toBeNull()
  })
})

describe('luminanceOf', () => {
  it('orders black below white', () => {
    const black = luminanceOf({ r: 0, g: 0, b: 0, a: 1 })
    const white = luminanceOf({ r: 255, g: 255, b: 255, a: 1 })
    expect(black).toBeLessThan(white)
    expect(white).toBeCloseTo(1, 3)
  })
})

describe('effectiveBackground', () => {
  it('stops at the first opaque ancestor', () => {
    const el = fakeElement('rgba(0, 0, 0, 0)', ['rgb(240, 240, 245)', 'rgb(10, 10, 12)'])
    const bg = effectiveBackground(el)
    expect(bg.r).toBe(240)
    expect(bg.a).toBeCloseTo(1, 2)
  })

  it('blends a translucent layer over white into a light reading', () => {
    const el = fakeElement('rgba(10, 12, 16, 0.12)', ['rgb(255, 255, 255)'])
    const bg = effectiveBackground(el)
    // 12% near-black over white stays bright.
    expect(luminanceOf(bg)).toBeGreaterThan(0.55)
  })

  it('reads a dark panel as dark', () => {
    const el = fakeElement('rgb(18, 20, 26)')
    expect(luminanceOf(effectiveBackground(el))).toBeLessThan(0.55)
  })
})

describe('themeFor / applyCardTheme', () => {
  it('picks dark for a dark panel and light for a light one', () => {
    expect(themeFor(fakeElement('rgb(18, 20, 26)'))).toBe('dark')
    expect(themeFor(fakeElement('rgb(248, 250, 252)'))).toBe('light')
  })

  it('tags the element and is idempotent', () => {
    const attrs = new Map<string, string>()
    const el = {
      getAttribute: (name: string) => attrs.get(name) ?? null,
      setAttribute: (name: string, value: string) => { attrs.set(name, value) },
    } as unknown as HTMLElement
    expect(applyCardTheme(el)).toBe('dark')
    expect(attrs.get('data-dbq-theme')).toBe('dark')
    applyCardTheme(el)
    expect(attrs.get('data-dbq-theme')).toBe('dark')
  })

  it('tolerates a null element', () => {
    expect(applyCardTheme(null)).toBe('dark')
    expect(applyCardTheme(undefined)).toBe('dark')
  })
})

describe('Rgba type', () => {
  it('is structurally what the tests build', () => {
    const value: Rgba = { r: 1, g: 2, b: 3, a: 1 }
    expect(value.a).toBe(1)
  })
})
