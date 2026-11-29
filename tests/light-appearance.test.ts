import { describe, expect, it } from 'vitest'

import { DOUBAO_CARD_CSS as CSS } from '../src/client/styles.ts'

/** Every custom property declared inside `block`, as name -> value. */
function declaredIn(block: string): Map<string, string> {
  const out = new Map<string, string>()
  const re = /(--dsw-[a-z0-9-]+)\s*:\s*([^;]+);/g
  let m: RegExpExecArray | null
  while ((m = re.exec(block)) !== null) out.set(m[1] as string, m[2]!.trim())
  return out
}

/** The light-appearance block, or '' when the stylesheet has none. */
function lightBlock(source: string): string {
  const at = source.indexOf('@media (prefers-color-scheme: light)')
  if (at < 0) return ''
  let depth = 0
  for (let i = at; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return source.slice(at, i + 1)
    }
  }
  return ''
}

describe('card appearance', () => {
  it('is not dark by construction', () => {
    // A dark-only card renders as a black slab inside a light host. These two
    // literals were exactly that, and neither may come back.
    expect(CSS).not.toContain('linear-gradient(180deg, #191c22 0%, #14161b 100%)')
    expect(CSS).not.toContain('color: #e8eaed;')
  })

  it('draws its surfaces from theme tokens', () => {
    // Without this the media block below would have nothing to restyle: a
    // literal surface ignores every custom property declared around it.
    expect(CSS).toContain('var(--dsw-alias-bg-layer-3, #14161b)')
  })

  it('ships a light override for the system appearance', () => {
    const block = lightBlock(CSS)
    expect(block).not.toBe('')
    const declared = declaredIn(block)
    // Text and surface both, or the pair stays half dark and unreadable.
    expect(declared.get('--dsw-alias-label-primary')).toBeDefined()
    expect(declared.get('--dsw-alias-bg-layer-3')).toBeDefined()
  })

  it('inverts text against surface instead of darkening both', () => {
    const declared = declaredIn(lightBlock(CSS))
    const luma = (hex: string): number => {
      const h = hex.replace('#', '')
      return parseInt(h.slice(0, 2), 16) + parseInt(h.slice(2, 4), 16) + parseInt(h.slice(4, 6), 16)
    }
    const label = declared.get('--dsw-alias-label-primary') ?? ''
    const surface = declared.get('--dsw-alias-bg-layer-3') ?? ''
    // Light means dark text on a light surface. Copying the dark values into
    // the block would look like a fix while changing nothing.
    expect(luma(label)).toBeLessThan(luma(surface))
  })
})
