/**
 * Turn routing: which egress a single request may take.
 *
 * WHY THIS IS A SEPARATE MODULE
 *
 * Before this, the same question — "may this turn go through the official page?"
 * — was asked in three places that had to agree but were written independently:
 * the primary call in `streamChat`, the rescue that retries a risk challenge
 * through the page, and the fallback that drops out of task mode. They agreed
 * only by inspection. A turn the rules disqualified (a skill turn, an image
 * request, task mode) could still be rescued through a channel it was never
 * eligible for, and the only symptom was a confusing second failure.
 *
 * The reference implementation (`dsh-our-free-model`) solves the same problem by
 * keeping egress selection in one layer that the adapters consume. This module
 * is that layer: the decision is a pure function of the request, so it can be
 * tested without a socket and cannot drift between call sites.
 *
 * @module dsh-connect-doubao-plus/route
 */

/** The channel one attempt uses. */
export type Egress = 'direct' | 'page' | 'desktop'

/** Request facts the decision depends on — nothing else is consulted. */
export interface RouteFacts {
  /** Whether the turn needs the 「工作任务」 runtime. */
  taskMode: boolean
  /** A specialized skill (生图 and friends) owns its own channel. */
  skill?: string | undefined
  /** The model id, so the image model can be held on the direct path. */
  modelKey?: string | undefined
  /** The caller insisted on the page (a rescue), overriding the global toggle. */
  forcedPage: boolean
  /**
   * Whether the user turned the relay on (`DSH_DOUBAO_BROWSER_RELAY`).
   *
   * Kept apart from {@link pageAvailable} on purpose. Forcing the page overrides
   * this toggle — a rescue is allowed to use the page even when the user has not
   * opted into it — but it can NEVER override availability. Conflating the two
   * made a rescue fire against an unavailable relay, which is exactly the bug
   * the previous revision fixed and a merge would have reintroduced.
   */
  pageEnabled: boolean
  /** Whether a browser can actually serve a turn right now. */
  pageAvailable: boolean
  /**
   * Opt-in real desktop-client bridge. It owns the whole turn: no cookie
   * replay, no browser composer fallback, no direct rescue. A desktop UI error
   * must be shown as such rather than silently sending the prompt direct.
   */
  desktopEnabled?: boolean | undefined
}

/** One attempt in the ordered plan for a turn. */
export interface PlannedAttempt {
  egress: Egress
  /** True when this attempt leaves task mode (the runtime-missing fallback). */
  dropsTaskMode: boolean
  /** Why this attempt exists, for logs and tests. */
  reason: 'primary' | 'task-fallback' | 'risk-rescue' | 'network-retry'
}

/**
 * Whether a turn may ever reach the official page.
 *
 * Task turns, skill turns and the image model keep their specialized channels.
 * Everything else can go through a real browser, which signs with the TLS/JS
 * fingerprint Node cannot imitate — measured 2026-11-26, the direct path was
 * refused while the same account answered normally through the page.
 */
export function pageEligible(facts: RouteFacts): boolean {
  if (facts.desktopEnabled === true) return false
  if (facts.taskMode) return false
  if (facts.skill !== undefined) return false
  if (facts.modelKey === IMAGE_MODEL_ID) return false
  // Availability is a hard requirement: an unreachable page cannot answer, and
  // planning a rescue onto it turns one clear failure into two confusing ones.
  if (!facts.pageAvailable) return false
  return facts.forcedPage || facts.pageEnabled
}

/**
 * Imported, never re-typed.
 *
 * The first draft of this module hard-coded the model id, which disagreed with
 * the catalog and would have silently allowed a 生图 turn onto the page path.
 * The catalog is the single source of truth for model identity.
 */
import { DOUBAO_IMAGE_MODEL_ID as IMAGE_MODEL_ID } from './doubao-catalog.ts'

/**
 * The egress the FIRST attempt uses.
 *
 * Kept separate from {@link planAttempts} because it is also the answer the shim
 * reports when describing where a turn went.
 */
export function primaryEgress(facts: RouteFacts): Egress {
  if (facts.desktopEnabled === true) return 'desktop'
  return pageEligible(facts) ? 'page' : 'direct'
}

/** A failure that a different egress could plausibly fix. */
export interface RouteFailure {
  /** The page demanded a challenge, or the direct path was rate limited. */
  riskChallenge: boolean
  /** The task runtime the desktop client normally attaches was unreachable. */
  taskRuntimeMissing: boolean
  /**
   * True once any part of the answer reached the client. A rescue after this
   * point would replay content the user already saw, so it is never planned.
   */
  emittedText: boolean
  /** An acknowledged turn can be billed before the first text delta. */
  acknowledged?: boolean
  /**
   * The direct channel failed before any delivery or acknowledgement with a
   * retryable transport error (silence timeout, parse overflow, refused
   * connection). One same-channel retry is safe: the client has seen nothing
   * and no server turn id exists yet.
   */
  transientNetwork?: boolean
}

/**
 * Plan the REMAINING attempts after a failure, in order.
 *
 * Returns an empty list when nothing else may be tried — which is the common
 * case: most failures are terminal, and a rescue is only safe while nothing was
 * shown to the user.
 *
 * The two rules that matter, both learned the hard way:
 *
 *   - A rescue must not replay a turn that already streamed text. Duplicated
 *     answers are worse than a clean failure.
 *   - A task turn whose runtime is missing falls back to PLAIN mode on the same
 *     channel before the page is considered. The runtime is attached by the
 *     desktop client, so dropping task mode is what actually unsticks it.
 */
export function planAttempts(
  facts: RouteFacts,
  failure: RouteFailure,
): PlannedAttempt[] {
  if (failure.acknowledged || failure.emittedText) return []
  const attempts: PlannedAttempt[] = []

  // A direct turn that failed with a retryable transport error before any
  // delivery or acknowledgement gets ONE same-channel retry. This is the
  // silent-timeout recovery: the failure is transient and the client saw
  // nothing, so surfacing it would ask the user to retry something the plugin
  // can retry itself. The attempt is still terminal after it runs (the loop
  // only plans after a primary attempt), so a second failure surfaces.
  if (failure.transientNetwork
    && primaryEgress(facts) === 'direct'
    && facts.skill !== 'imageGen'
    && facts.modelKey !== IMAGE_MODEL_ID) {
    attempts.push({ egress: 'direct', dropsTaskMode: false, reason: 'network-retry' })
  }

  // A task turn that never reached its runtime may retry as plain chat only
  // while the client is still blank. Once prose OR reasoning escaped, a replay
  // would show two attempts at the same turn; a clean error is the safer result.
  if (facts.taskMode && failure.taskRuntimeMissing && facts.desktopEnabled !== true) {
    attempts.push({ egress: 'direct', dropsTaskMode: true, reason: 'task-fallback' })
  }

  // Risk rescue through the page: only when nothing was shown, and only when the
  // page can actually answer. Planning it after a partial answer is the bug this
  // function exists to make impossible.
  if (failure.riskChallenge) {
    const rescueFacts: RouteFacts = { ...facts, forcedPage: true }
    if (pageEligible(rescueFacts)) {
      attempts.push({ egress: 'page', dropsTaskMode: facts.taskMode, reason: 'risk-rescue' })
    }
  }

  return attempts
}

/**
 * Pick the first planned attempt whose reason has not already run.
 *
 * Recovery paths are independent and each may run at most once. Filtering by
 * the reasons already tried keeps `network-retry` from blocking a still-valid
 * `risk-rescue` / `task-fallback` on the next failure while guaranteeing the
 * stream loop can never repeat a path (CodeRabbit round 21).
 */
export function nextAttempt(
  facts: RouteFacts,
  failure: RouteFailure,
  tried: ReadonlySet<PlannedAttempt['reason']>,
): PlannedAttempt | undefined {
  return planAttempts(facts, failure).find((attempt) => !tried.has(attempt.reason))
}
