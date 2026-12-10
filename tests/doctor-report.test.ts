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
import { describe, expect, it } from 'vitest'

import { reportOk } from '../src/cli-doctor.ts'

const doctorSource = readFileSync(new URL('../src/cli-doctor.ts', import.meta.url), 'utf8')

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

  it('explains the skip instead of calling it a failure', () => {
    // The reason has to say WHY, or the user reads a bare "skip" as a fault.
    expect(doctorSource).toContain('OUTSIDE the Harness host')
  })
})
