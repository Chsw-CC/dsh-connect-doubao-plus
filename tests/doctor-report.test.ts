/**
 * What counts as a passing `doctor` run.
 *
 * The command exists to answer one question — "is this install healthy?" — so a
 * report that fails on a SKIP teaches the user to ignore it. That happened for
 * real: `node lib/cli-doctor.js` run from the installed profile skipped the
 * provider check (its peer dependencies live inside the host, not in a plugin's
 * node_modules) and then printed "some checks did not pass" with exit code 1
 * while credentials, identity, account, quota, models and project were all ok.
 *
 * The second regression is why that file even got that far: the adapter it needs
 * was imported STATICALLY, so the module died with ERR_MODULE_NOT_FOUND before a
 * single check ran whenever the host's peer dependencies were absent. The import
 * must stay dynamic — that is asserted from the source, because the missing peer
 * is the normal state on a user's machine and cannot be reproduced on a CI box.
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/doubao-gateway.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/doubao-gateway.ts')>()
  return {
    ...actual,
    gatewayEnabled: vi.fn(() => true),
    gatewayConfig: vi.fn(() => ({ url: 'http://127.0.0.1:1', apiKey: '' })),
    gatewayProbe: vi.fn(async () => ({ ok: false, detail: 'offline fixture' })),
  }
})

vi.mock('../src/pi-ai-version.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/pi-ai-version.ts')>()
  return { ...actual, resolvedPiAiVersion: vi.fn(() => '0.82.1') }
})

import { piAiVersionCheck, reportOk, runDoctor } from '../src/cli-doctor.ts'
import { resolvedPiAiVersion } from '../src/pi-ai-version.ts'

const doctorSource = readFileSync(new URL('../src/cli-doctor.ts', import.meta.url), 'utf8')

/**
 * CodeRabbit round 29: the SAME peer-import regexes the source check below
 * uses, applied to a raw source string — so the test can prove the check
 * REJECTS every banned binding form (and passes a legal node: import) without
 * a regex regression silently loosening it.
 */
function rejectsPeerImport(source: string): boolean {
  return /^\s*(?:import|export)\s+(?:type\s+)?(?:\{[^{}]*\}|[\w$]+\s*,\s*\{[^{}]*\}|[\w$]+\s*,\s*\*\s+as\s+[\w$]+|\*\s+as\s+[\w$]+|\*\s+|[\w$]+)\s*from\s+['"]@(?:deepseek-ai|earendil-works)\//m.test(source)
    || /^\s*import\s+['"]@(?:deepseek-ai|earendil-works)\//m.test(source)
}

describe('reportOk', () => {
  it('passes when every check is ok', () => {
    expect(reportOk([{ status: 'ok' }, { status: 'ok' }])).toBe(true)
  })

  it('passes when a check is skipped', () => {
    // The provider check skips outside the host; that is not a fault.
    expect(reportOk([{ status: 'ok' }, { status: 'skip' }])).toBe(true)
  })

  it('fails when any check failed, even next to a skip', () => {
    expect(reportOk([{ status: 'ok' }, { status: 'skip' }, { status: 'fail' }])).toBe(false)
  })

  it('fails on an all-skip report only if one of them failed', () => {
    expect(reportOk([{ status: 'skip' }])).toBe(true)
    expect(reportOk([{ status: 'fail' }])).toBe(false)
  })
})

describe('doctor stays runnable outside the host', () => {
  it('imports the adapter dynamically, not at module load', () => {
    // A static import is what made the file unevaluatable without the host.
    expect(doctorSource).not.toMatch(/^import \{[^}]*createDoubaoAdapter[^}]*\} from '\.\/doubao-adapter\.ts'/m)
    expect(doctorSource).toContain("await import('./doubao-adapter.ts')")
  })

  it('static dependency graph never imports a host peer such as schemastery or pi-ai', () => {
    // CodeRabbit round 18: standalone doctor failed at startup with
    // ERR_MODULE_NOT_FOUND for @deepseek-ai/schemastery because doubao-store
    // and doubao-status pulled the schema module in. Pure constants/readers
    // live in doubao-config-values.ts; none of these modules may import a
    // host peer (or the schema module) statically.
    const peerFree = ['cli-doctor.ts', 'doubao-store.ts', 'doubao-status.ts', 'cli-probe.ts', 'doubao-config-values.ts']
    // CodeRabbit round 29: the SAME binding forms the source check rejects,
    // asserted against source STRINGS so a regex regression cannot silently
    // loosen the check — including the two forms round 25 missed: a default
    // binding COMBINED with a namespace binding, and a side-effect-only
    // import (no `from`, so the from-based check passes it).
    const peerImport = '@deepseek-ai/schemastery'
    for (const banned of [
      `import { Schema } from '${peerImport}'`,
      `import Schema from '${peerImport}'`,
      `import Schema, { SchemaType } from '${peerImport}'`,
      `import * as schema from '${peerImport}'`,
      `import Schema, * as schema from '${peerImport}'`,
      `import '${peerImport}'`,
      `export * from '${peerImport}'`,
    ]) {
      expect(rejectsPeerImport(banned), banned).toBe(true)
    }
    expect(rejectsPeerImport("import { join } from 'node:path'")).toBe(false)
    for (const file of peerFree) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
      // CodeRabbit round 30: the source check must reuse the SAME
      // counterexample-tested detector (rejectsPeerImport) instead of a
      // second, drift-prone copy of the regexes — otherwise a check that
      // misses a banned form again passes while the source happens to be
      // clean.
      expect(rejectsPeerImport(source), file).toBe(false)
      // CodeRabbit round 29: BOTH ways of pulling the schema module in —
      // the `from` form and a side-effect-only `import './doubao-config.ts'`
      // (no `from`, so the from-based check passes it).
      expect(source, file).not.toMatch(/(?:from\s+|^\s*import\s+)['"]\.\/doubao-config\.ts['"]/m)
    }
    const valuesSource = readFileSync(new URL('../src/doubao-config-values.ts', import.meta.url), 'utf8')
    expect(valuesSource).not.toMatch(/^import\s/m)
    expect(valuesSource).toContain('export interface DoubaoSettings')
    expect(valuesSource).toContain('export function projectIdOf')
  })

  it('explains the skip instead of calling it a failure', () => {
    // The reason has to say WHY, or the user reads a bare "skip" as a fault.
    expect(doctorSource).toContain('OUTSIDE the Harness host')
  })
})

describe('piAiVersionCheck', () => {
  it('reports a supported resolved version', () => {
    const check = piAiVersionCheck('1.11.0')
    expect(check.status).toBe('ok')
    expect(check.detail).toContain('@earendil-works/pi-ai@1.11.0')
  })

  it('fails with the resolved version and recovery guidance when unsupported', () => {
    const check = piAiVersionCheck('0.82.1')
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('@earendil-works/pi-ai@0.82.1')
    expect(check.detail).toContain('restart DeepSeek Harness')
  })

  it('fails when the resolved version cannot be read', () => {
    const check = piAiVersionCheck(undefined)
    expect(check.status).toBe('fail')
    expect(check.detail).toContain('could not be read')
  })
})

describe('runDoctor gateway path', () => {
  it('includes the pi-ai version check before the gateway early return', async () => {
    vi.mocked(resolvedPiAiVersion).mockReturnValue('0.82.1')
    // CodeRabbit round 31: the shared module mock returns ok:false for the
    // gateway probe, so report.ok would be false REGARDLESS of the version
    // check — a regression that reported an unsupported pi-ai as ok would
    // still pass. A HEALTHY probe in THIS test isolates the version check as
    // the reason report.ok is false.
    const { gatewayProbe } = await import('../src/doubao-gateway.ts')
    vi.mocked(gatewayProbe).mockResolvedValue({ ok: true, detail: 'healthy gateway fixture' })

    const report = await runDoctor()
    const check = report.checks.find((entry) => entry.name === 'pi-ai')

    expect(check?.status).toBe('fail')
    expect(check?.detail).toContain('@earendil-works/pi-ai@0.82.1')
    expect(report.ok).toBe(false)
  })
})
