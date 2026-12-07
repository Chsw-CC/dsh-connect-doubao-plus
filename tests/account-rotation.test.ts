/**
 * Account rotation contract.
 *
 * The rule under test is deliberately narrower than the reference
 * implementation's `shouldRotate`, which retries on every kind except a plan
 * rejection and an oversized body. Doubao's failures carry meanings trae's do
 * not — a task-runtime error is a mode toggle, an oversized body is the host's
 * cue to compact, a content block is the user's own wording — and rotating for
 * any of those spends another account's quota on a request that fails the same
 * way everywhere.
 */
import { afterEach, describe, expect, it } from 'vitest'

import {
  ACCOUNT_COOLDOWN_MS,
  clearAccountCooldown,
  isAccountCooling,
  markAccountUnhealthy,
  nextAccountCandidate,
  preferAccount,
  resetRotationState,
  rotationFor,
} from '../src/doubao-rotation.ts'

afterEach(() => resetRotationState())

describe('rotationFor', () => {
  it('rotates a spent quota and moves the default account', () => {
    expect(rotationFor('quota_exhausted')).toEqual({ rotate: true, cooldown: true, persist: true })
  })

  it('rotates a dead session', () => {
    expect(rotationFor('session_dead')).toMatchObject({ rotate: true, persist: true })
  })

  it('rotates a risk-control block WITHOUT moving the default account', () => {
    // Serving this turn elsewhere is right; silently migrating the user's
    // default account because of one 403 is not.
    expect(rotationFor('rate_limited')).toEqual({ rotate: true, cooldown: true, persist: false })
  })

  it.each([
    'network',
    'upstream',
    'task_runtime_unavailable',
    'context_overflow',
    'content_blocked',
    'project_rejected',
  ] as const)('does not rotate %s', (kind) => {
    expect(rotationFor(kind)).toEqual({ rotate: false, cooldown: false, persist: false })
  })
})

describe('account cooldown', () => {
  it('cools an account that hit a rotatable failure', () => {
    markAccountUnhealthy('a', 'quota_exhausted')
    expect(isAccountCooling('a')).toBe(true)
  })

  it('leaves the account alone after a request-shaped failure', () => {
    markAccountUnhealthy('a', 'context_overflow')
    expect(isAccountCooling('a')).toBe(false)
  })

  it('expires on its own', () => {
    const now = 1_000_000
    markAccountUnhealthy('a', 'rate_limited', now)
    expect(isAccountCooling('a', now + ACCOUNT_COOLDOWN_MS - 1)).toBe(true)
    expect(isAccountCooling('a', now + ACCOUNT_COOLDOWN_MS)).toBe(false)
  })

  it('is cleared by a successful turn', () => {
    markAccountUnhealthy('a', 'quota_exhausted')
    clearAccountCooldown('a')
    expect(isAccountCooling('a')).toBe(false)
  })
})

describe('preferAccount', () => {
  it('takes the active account when nothing is cooling', () => {
    const roster = [{ id: 'a' }, { id: 'b' }]
    expect(preferAccount(roster)).toEqual({ account: roster[0], allCooling: false })
  })

  it('routes past a cooling account', () => {
    const roster = [{ id: 'a' }, { id: 'b' }]
    markAccountUnhealthy('a', 'quota_exhausted')
    expect(preferAccount(roster)?.account.id).toBe('b')
  })

  it('still serves a single-account pool whose account is cooling', () => {
    // The whole point: a cooling timestamp must not become a refusal. In this
    // pool there is nowhere else to go, and the mechanisms that DO know better
    // (quota gate, risk circuit, revocation) live further down the same path.
    const roster = [{ id: 'a' }]
    markAccountUnhealthy('a', 'rate_limited')
    expect(preferAccount(roster)).toEqual({ account: roster[0], allCooling: true })
  })

  it('falls back to the head when every account is cooling', () => {
    const roster = [{ id: 'a' }, { id: 'b' }]
    markAccountUnhealthy('a', 'quota_exhausted')
    markAccountUnhealthy('b', 'quota_exhausted')
    expect(preferAccount(roster)).toEqual({ account: roster[0], allCooling: true })
  })

  it('reports nothing for an empty roster', () => {
    expect(preferAccount([])).toBeUndefined()
  })
})

describe('nextAccountCandidate', () => {
  const roster = [
    { id: 'a', credentials: { ok: true } },
    { id: 'b', credentials: { ok: true } },
    { id: 'c', credentials: { ok: true } },
  ]

  it('moves to the account after the one that failed', () => {
    expect(nextAccountCandidate(roster, 'a')?.id).toBe('b')
  })

  it('wraps around rather than giving up', () => {
    expect(nextAccountCandidate(roster, 'c')?.id).toBe('a')
  })

  it('skips an account that is cooling', () => {
    markAccountUnhealthy('b', 'quota_exhausted')
    expect(nextAccountCandidate(roster, 'a')?.id).toBe('c')
  })

  it('skips a signed-out account', () => {
    const broken = [roster[0]!, { id: 'b', credentials: { ok: false } }, roster[2]!]
    expect(nextAccountCandidate(broken, 'a')?.id).toBe('c')
  })

  it('returns nothing when every other account is unusable', () => {
    markAccountUnhealthy('b', 'quota_exhausted')
    markAccountUnhealthy('c', 'quota_exhausted')
    expect(nextAccountCandidate(roster, 'a')).toBeUndefined()
  })

  it('never returns the account that just failed', () => {
    const single = [{ id: 'a', credentials: { ok: true } }]
    expect(nextAccountCandidate(single, 'a')).toBeUndefined()
  })
})
