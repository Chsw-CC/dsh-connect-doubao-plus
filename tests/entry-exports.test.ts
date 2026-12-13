/**
 * The entry module's two export surfaces must agree.
 *
 * DSH 0.2 reads `name`/`inject`/`apply`/`Config` as named exports. DSH 0.3
 * resolves the plugin from the module's **default** export when one exists and
 * reads the settings schema from `runtime.Config`. A default export that only
 * carried `name`/`inject`/`apply` made the plugin look schema-less on 0.3: the
 * provider worked, `settings.configure()` succeeded, and the settings row still
 * vanished. The bundler also renamed the re-exported binding once, which turned
 * the same mistake into a `ReferenceError: Config is not defined` at import
 * time. Both failure modes are caught here before a tarball is built.
 */
import { describe, expect, it } from 'vitest'
import * as entry from '../src/index.ts'

describe('entry module exports', () => {
  it('keeps the settings schema on the default export the 0.3 loader reads', () => {
    expect(entry.Config).toBeDefined()
    expect(typeof (entry.Config as { toJSON?: unknown }).toJSON).toBe('function')
    const plugin = entry.default as Record<string, unknown>
    expect(plugin.Config).toBe(entry.Config)
  })

  it('keeps name, inject and apply identical on both surfaces', () => {
    const plugin = entry.default as Record<string, unknown>
    expect(plugin.name).toBe(entry.name)
    expect(plugin.inject).toBe(entry.inject)
    expect(plugin.apply).toBe(entry.apply)
  })
})
