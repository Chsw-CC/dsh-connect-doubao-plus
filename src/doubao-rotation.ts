/**
 * Account rotation policy.
 *
 * Two questions the retry loop used to answer inline, split apart because they
 * are not the same question:
 *
 *   - may this failure be retried on a DIFFERENT account?
 *   - does it leave the account it failed on unusable for a while?
 *
 * A rate-limit challenge is worth trying elsewhere at once, yet the account that
 * hit it may answer normally a minute later. A dead session is the opposite: it
 * never recovers by itself. A quota that is spent recovers next cycle. Collapsing
 * these into one ladder is what makes failover either too eager or too slow.
 *
 * The reference implementation (trae) rotates on every failure that is not a
 * plan rejection or an oversized body. That rule cannot be copied here, because
 * Doubao's failures carry meanings trae's do not: a task-runtime error is a mode
 * toggle, an oversized body is the host's cue to compact, and a content block is
 * the user's own wording. Rotating for any of those spends another account's
 * quota on a request that fails identically.
 */
import type { DoubaoErrorKind } from './doubao-upstream.ts'

export interface RotationVerdict {
  /** Whether another account may be tried for this same turn. */
  rotate: boolean
  /** Whether the failed account should be avoided for a while. */
  cooldown: boolean
  /** Whether the move is durable enough to become the persisted active account. */
  persist: boolean
}

const NEVER: RotationVerdict = { rotate: false, cooldown: false, persist: false }

/**
 * What a failure means for the account it happened on.
 *
 * `rate_limited` rotates but does NOT persist: a slider challenge is usually
 * about one account's recent traffic, so serving this turn elsewhere is right
 * while silently migrating the user's default account is not.
 */
export function rotationFor(kind: DoubaoErrorKind): RotationVerdict {
  switch (kind) {
    // Spent quota: try the pool, remember the state, move the default.
    case 'quota_exhausted':
      return { rotate: true, cooldown: true, persist: true }
    // The login itself is gone. Another account can serve the turn, and this one
    // must not be preferred again until it is signed in afresh.
    case 'session_dead':
      return { rotate: true, cooldown: true, persist: true }
    // Risk control on one account; the request itself was fine.
    case 'rate_limited':
      return { rotate: true, cooldown: true, persist: false }
    // Everything else fails the same way on every account: a dead socket, a 5xx,
    // a missing local runtime, a body over the byte wall, moderated wording, or a
    // project id belonging to someone else.
    default:
      return NEVER
  }
}

/** How long a failed account stays out of the rotation. */
export const ACCOUNT_COOLDOWN_MS = 60_000

const cooling = new Map<string, number>()

/** Mark an account that just failed. A no-op for failures that say nothing about the account. */
export function markAccountUnhealthy(
  id: string,
  kind: DoubaoErrorKind,
  now: number = Date.now(),
): void {
  if (!rotationFor(kind).cooldown) return
  if (cooling.size >= 256 && !cooling.has(id)) {
    const oldest = cooling.keys().next().value
    if (oldest !== undefined) cooling.delete(oldest)
  }
  cooling.set(id, now + ACCOUNT_COOLDOWN_MS)
}

/** Whether an account is still inside its cooldown window. */
export function isAccountCooling(id: string, now: number = Date.now()): boolean {
  const until = cooling.get(id)
  if (until === undefined) return false
  if (now >= until) {
    cooling.delete(id)
    return false
  }
  return true
}

/** Forget an account's cooldown — a successful turn is proof it works. */
export function clearAccountCooldown(id: string | undefined): void {
  if (id !== undefined) cooling.delete(id)
}

/** Drop all rotation state. Only for tests. */
export function resetRotationState(): void {
  cooling.clear()
}

/**
 * Pick the account a turn should start on.
 *
 * Cooling is a PREFERENCE, not a gate. A pool of one has nothing to route
 * around, and refusing the turn outright would turn a transient risk challenge
 * into sixty seconds of "豆包 is broken" — while the purpose-built mechanisms
 * for those failures (the quota gate, the risk circuit, session revocation) are
 * already further down this path and know more than a timestamp does.
 *
 * So: prefer a healthy member, and fall back to the roster head when every
 * candidate is cooling. `allCooling` is reported rather than swallowed so the
 * caller can say so in its diagnostics instead of looking like it forgot.
 */
export function preferAccount<T extends { id: string }>(
  roster: readonly T[],
  isCooling: (id: string) => boolean = isAccountCooling,
): { account: T; allCooling: boolean } | undefined {
  const head = roster[0]
  if (head === undefined) return undefined
  const healthy = roster.find((entry) => !isCooling(entry.id))
  return healthy === undefined
    ? { account: head, allCooling: true }
    : { account: healthy, allCooling: false }
}

/**
 * Walk past the account that just failed and return the next usable member.
 *
 * Ordered from the failed account rather than from the head of the roster so a
 * retry never lands back on an account already tried this turn. Cooling members
 * are skipped: retrying a just-failed account is how a failover turns into a
 * loop.
 */
export function nextAccountCandidate<T extends { id: string; credentials: { ok: boolean } }>(
  roster: readonly T[],
  currentId: string | undefined,
  isCooling: (id: string) => boolean = isAccountCooling,
): T | undefined {
  const index = roster.findIndex((entry) => entry.id === currentId)
  const ordered = index < 0 ? roster : [...roster.slice(index + 1), ...roster.slice(0, index)]
  return ordered.find((entry) => entry.credentials.ok && !isCooling(entry.id))
}
