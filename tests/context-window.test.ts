/**
 * The declared context window must stay on the safe side of the request-body
 * wall.
 *
 * This is a REGRESSION GUARD, not a preference. Doubao rejects a chat request
 * whose UTF-8 body exceeds 262,144 bytes (measured 2026-11-22: 262,144 ASCII
 * characters pass, 262,145 fail) and answers with 710020202 "common invalid
 * param" — NOT a context-length error. So a window that merely looks like the
 * marketing figure does not fail loudly; it lets the host's compaction
 * threshold drift past the wall, after which every request fails with a
 * misleading error.
 *
 * The arithmetic pinned below is what makes 128_000 safe and 300_000 / 256_000
 * unsafe. The estimator prices at worst 4 UTF-8 bytes per token, and the host's
 * default compaction trigger for window W and output reservation O is
 * `min(W * 0.8, W - O - 65536)`.
 */
import { describe, expect, it } from 'vitest'

import { DOUBAO_CONTEXT_WINDOW, DOUBAO_MAX_TOKENS } from '../src/doubao-catalog.ts'

/** Measured ceiling on the request body, in UTF-8 bytes. */
const BODY_WALL_BYTES = 262_144
/** The host's default compaction headroom. */
const COMPACTION_HEADROOM = 65_536
/** Worst-case bytes per token in the host's estimator. */
const WORST_BYTES_PER_TOKEN = 4

describe('declared context window', () => {
  it('compacts before the request body hits the 256 KiB wall', () => {
    const trigger = Math.min(
      DOUBAO_CONTEXT_WINDOW * 0.8,
      DOUBAO_CONTEXT_WINDOW - DOUBAO_MAX_TOKENS - COMPACTION_HEADROOM,
    )
    expect(trigger).toBeGreaterThan(0)
    expect(trigger * WORST_BYTES_PER_TOKEN).toBeLessThan(BODY_WALL_BYTES)
  })

  it('would NOT be safe at the 300k the server advertises, nor at 256k', () => {
    // Shows the arithmetic that made the smaller value correct, so re-deriving
    // the constant cannot silently walk back over the wall. 300_000 is not a
    // guess: the usage panel reports 「94.9K/300.0K」, i.e. the server's own
    // `total_window_size`.
    for (const candidate of [300_000, 256_000]) {
      const trigger = Math.min(candidate * 0.8, candidate - DOUBAO_MAX_TOKENS - COMPACTION_HEADROOM)
      expect(trigger * WORST_BYTES_PER_TOKEN).toBeGreaterThan(BODY_WALL_BYTES)
    }
  })

  it('advertised 300k cannot even be filled inside the byte wall', () => {
    // The decisive check: one byte per token is the best any encoding can do,
    // so 262,144 bytes caps a request at 262,144 tokens. Filling a 300k window
    // would need sub-byte tokens, so the advertised figure is unreachable and
    // must never drive the compaction threshold.
    expect(BODY_WALL_BYTES).toBeLessThan(300_000)
  })

  it('keeps a positive preservation budget so compaction can resolve', () => {
    // A window small enough that `W - O - headroom` goes non-positive makes the
    // policy unresolvable and stops automatic compaction entirely (the 64k case).
    expect(DOUBAO_CONTEXT_WINDOW - DOUBAO_MAX_TOKENS - COMPACTION_HEADROOM).toBeGreaterThan(0)
  })
})
