import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DoubaoUpstreamError,
  DOUBAO_ERROR_HINTS,
  classifyDoubaoFailure,
  clearRiskCircuit,
  isInvalidParamFailure,
  isProjectRejectedFailure,
  riskCircuitRemainingMs,
} from '../src/doubao-upstream.ts'
import { errorCodeFor } from '../src/doubao-shim.ts'
describe('project refusal surfaces as its own class', () => {
  it('is not filed under upstream', () => {
    const rejected = new DoubaoUpstreamError('约束', CODE_PROJECT_CONSTRAINT)
    expect(classifyDoubaoFailure(rejected)).toBe('project_rejected')
    // A slider challenge must stay rate_limited: demoting the project on one
    // of those would move every later conversation out of a healthy project.
    // A bare 710022004 is the umbrella code with no graded slider evidence, so it
    // must NOT read as a challenge: that is what sent users to a nonexistent slider.
    expect(classifyDoubaoFailure(new DoubaoUpstreamError('限流', CODE_RATE_LIMITED))).toBe('throttled')
    const graded = new DoubaoUpstreamError('滑块', CODE_RATE_LIMITED, true)
    expect(classifyDoubaoFailure(graded)).toBe('rate_limited')
  })

  it('reports a config code the host will not retry', () => {
    // NOT 502/SERVER: a wrong project id is not the server breaking, and SERVER
    // invites the host's retry loop on the one error no retry can clear.
    expect(errorCodeFor('project_rejected', false)).toBe('PROJECT_REJECTED')
    expect(DOUBAO_ERROR_HINTS.project_rejected).toContain('712017004')
    expect(DOUBAO_ERROR_HINTS.project_rejected).toContain('projectName')
  })
})


const CODE_RATE_LIMITED = 710022004
const CODE_PROJECT_CONSTRAINT = 712017004

describe('project rejection predicate', () => {
  it('recognises 712017004 and nothing else', () => {
    expect(isProjectRejectedFailure(new DoubaoUpstreamError('约束', CODE_PROJECT_CONSTRAINT))).toBe(true)
    expect(isProjectRejectedFailure(new DoubaoUpstreamError('风控', CODE_RATE_LIMITED))).toBe(false)
    expect(isProjectRejectedFailure(new DoubaoUpstreamError('参数', 710020202))).toBe(false)
    expect(isProjectRejectedFailure(new Error('boom'))).toBe(false)
    expect(isProjectRejectedFailure(undefined)).toBe(false)
  })

  it('does not overlap the invalid-param predicate', () => {
    const rejected = new DoubaoUpstreamError('约束', CODE_PROJECT_CONSTRAINT)
    expect(isInvalidParamFailure(rejected)).toBe(false)
    expect(isProjectRejectedFailure(rejected)).toBe(true)
  })
})

describe('risk circuit strikes', () => {
  let dir: string
  let statePath: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-risk-'))
    statePath = join(dir, 'circuit.json')
    process.env.DSH_DOUBAO_RISK_STATE_PATH = statePath
  })

  afterEach(() => {
    delete process.env.DSH_DOUBAO_RISK_STATE_PATH
    rmSync(dir, { recursive: true, force: true })
  })

  it('clears both the cooldown and the strike count once a human fixed it', () => {
    // A LEGACY global record (no `accounts`) still reads as a cooldown, which is
    // what an upgraded install keeps honouring until the record is rewritten.
    writeFileSync(statePath, JSON.stringify({ until: Date.now() + 60_000, strikes: 3 }), 'utf8')
    expect(riskCircuitRemainingMs()).toBeGreaterThan(0)
    clearRiskCircuit()
    // `--resume` means "a human dealt with the challenge", so no account may stay
    // cooling afterwards -- asserting the top-level fields would pin the OLD file
    // shape rather than the behaviour.
    expect(riskCircuitRemainingMs()).toBe(0)
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as { accounts?: Record<string, { until?: number }> }
    const cooling = Object.values(state.accounts ?? {}).filter(entry => (entry.until ?? 0) > 0)
    expect(cooling).toEqual([])
  })

  it('keeps a live cooldown readable and clears it on demand', () => {
    writeFileSync(statePath, JSON.stringify({ until: Date.now() + 60_000, strikes: 1 }), 'utf8')
    expect(riskCircuitRemainingMs()).toBeGreaterThan(0)
    clearRiskCircuit()
    expect(riskCircuitRemainingMs()).toBe(0)
  })
})
