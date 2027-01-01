/**
 * Turn routing contract.
 *
 * These pin the single decision that used to be re-derived in three places. The
 * rule that matters most is the one a merge would quietly break: forcing the
 * page may override the user's toggle, but it must NEVER override availability.
 */
import { describe, expect, it } from 'vitest'

import {
  nextAttempt,
  pageEligible,
  planAttempts,
  primaryEgress,
  type RouteFacts,
} from '../src/doubao-route.ts'

const base: RouteFacts = {
  taskMode: false,
  forcedPage: false,
  pageEnabled: false,
  pageAvailable: true,
}

describe('pageEligible', () => {
  it('uses the page when the user enabled the relay', () => {
    expect(pageEligible({ ...base, pageEnabled: true })).toBe(true)
  })

  it('keeps the direct path when the relay is off', () => {
    expect(pageEligible(base)).toBe(false)
  })

  it('keeps desktop opt-in out of the browser relay', () => {
    expect(pageEligible({ ...base, pageEnabled: true, desktopEnabled: true })).toBe(false)
  })

  it('lets a forced page override the toggle', () => {
    expect(pageEligible({ ...base, forcedPage: true })).toBe(true)
  })

  it('NEVER plans the page when it is unavailable, even when forced', () => {
    // The regression this guards: an unavailable relay must not be "rescued"
    // onto, or one clear failure becomes two.
    expect(pageEligible({ ...base, forcedPage: true, pageAvailable: false })).toBe(false)
  })

  it('holds task turns on their own channel', () => {
    expect(pageEligible({ ...base, taskMode: true, pageEnabled: true })).toBe(false)
  })

  it('holds skill turns on their own channel', () => {
    expect(pageEligible({ ...base, skill: 'image', pageEnabled: true })).toBe(false)
  })

  it('holds the image model on the direct path', () => {
    // Imported from the catalog, so this also fails if the two disagree.
    expect(pageEligible({ ...base, modelKey: 'image-gen', pageEnabled: true })).toBe(false)
  })
})

describe('primaryEgress', () => {
  it('reports the page when eligible', () => {
    expect(primaryEgress({ ...base, pageEnabled: true })).toBe('page')
  })

  it('reports the direct path otherwise', () => {
    expect(primaryEgress(base)).toBe('direct')
  })

  it('reports desktop when the real-client bridge is enabled', () => {
    expect(primaryEgress({ ...base, pageEnabled: true, desktopEnabled: true })).toBe('desktop')
  })
})

describe('planAttempts', () => {
  const clean = { riskChallenge: false, taskRuntimeMissing: false, emittedText: false }

  it('plans nothing for an ordinary failure', () => {
    expect(planAttempts(base, clean)).toEqual([])
  })

  it('plans one direct retry for an undelivered transient network failure', () => {
    expect(planAttempts(base, { ...clean, transientNetwork: true })).toEqual([
      { egress: 'direct', dropsTaskMode: false, reason: 'network-retry' },
    ])
    // Once anything reached the client or the turn was acknowledged, replaying
    // would duplicate visible output or bill a second server turn.
    expect(planAttempts(base, { ...clean, transientNetwork: true, emittedText: true })).toEqual([])
    expect(planAttempts(base, { ...clean, transientNetwork: true, acknowledged: true })).toEqual([])
  })

  it('does not plan a direct network retry for a page or desktop primary', () => {
    const pageFacts: RouteFacts = { ...base, pageEnabled: true }
    expect(planAttempts(pageFacts, { ...clean, transientNetwork: true })).toEqual([])
    const desktopFacts: RouteFacts = { ...base, desktopEnabled: true }
    expect(planAttempts(desktopFacts, { ...clean, transientNetwork: true })).toEqual([])
  })

  it('does not plan a network retry for image generation', () => {
    // Image generation is non-idempotent: resending would regenerate and bill
    // the turn twice (CodeRabbit round 21).
    expect(planAttempts({ ...base, skill: 'imageGen' }, { ...clean, transientNetwork: true })).toEqual([])
    expect(planAttempts({ ...base, modelKey: 'image-gen' }, { ...clean, transientNetwork: true })).toEqual([])
  })

  it('rescues a risk challenge through the page', () => {
    const plan = planAttempts(base, { ...clean, riskChallenge: true })
    expect(plan).toHaveLength(1)
    expect(plan[0]).toMatchObject({ egress: 'page', reason: 'risk-rescue' })
  })

  it('never rescues after text was already shown', () => {
    // Replaying a turn the user has partly seen is worse than a clean failure.
    expect(planAttempts(base, { ...clean, riskChallenge: true, emittedText: true })).toEqual([])
  })

  it('never rescues onto an unavailable page', () => {
    const facts = { ...base, pageAvailable: false }
    expect(planAttempts(facts, { ...clean, riskChallenge: true })).toEqual([])
  })

  it('drops task mode when the task runtime was missing', () => {
    const facts = { ...base, taskMode: true }
    const plan = planAttempts(facts, { ...clean, taskRuntimeMissing: true })
    expect(plan[0]).toMatchObject({ egress: 'direct', dropsTaskMode: true, reason: 'task-fallback' })
  })

  it('does not replay task mode after visible output escaped', () => {
    const facts = { ...base, taskMode: true }
    expect(planAttempts(facts, { ...clean, taskRuntimeMissing: true, emittedText: true })).toEqual([])
  })

  it('drops task mode before considering the page', () => {
    // A task turn is never page-eligible, so the plain-mode fallback on the same
    // channel is the only thing that can unstick it.
    const facts = { ...base, taskMode: true }
    const plan = planAttempts(facts, { ...clean, taskRuntimeMissing: true, riskChallenge: true })
    expect(plan[0]?.reason).toBe('task-fallback')
    expect(plan.some((attempt) => attempt.egress === 'page')).toBe(false)
  })

  it('never falls back from an opt-in desktop turn to direct or page', () => {
    const facts = { ...base, pageEnabled: true, desktopEnabled: true }
    expect(planAttempts(facts, { ...clean, taskRuntimeMissing: true })).toEqual([])
    expect(planAttempts(facts, { ...clean, riskChallenge: true })).toEqual([])
  })
})

describe('nextAttempt', () => {
  const clean = { riskChallenge: false, taskRuntimeMissing: false, emittedText: false }

  it('keeps a later recovery path available after an earlier one failed', () => {
    // CodeRabbit round 23: the failure must enable BOTH recovery paths so the
    // tried network-retry actually precedes the page rescue in the candidate
    // plan. With only riskChallenge, network-retry is never planned and a
    // degenerate nextAttempt (returning planAttempts[0] unfiltered) would
    // still pass. planAttempts orders network-retry before risk-rescue, so
    // skipping the tried network-retry must yield the page rescue.
    const failure = { ...clean, transientNetwork: true, riskChallenge: true }
    expect(planAttempts(base, failure).map((a) => a.reason)).toEqual(['network-retry', 'risk-rescue'])
    const tried = new Set(['primary', 'network-retry'] as const)
    expect(nextAttempt(base, failure, tried)).toMatchObject({
      egress: 'page',
      reason: 'risk-rescue',
    })
  })

  it('never returns a recovery reason that already ran', () => {
    const tried = new Set(['primary', 'network-retry'] as const)
    expect(nextAttempt(base, { ...clean, transientNetwork: true }, tried)).toBeUndefined()
  })
})
