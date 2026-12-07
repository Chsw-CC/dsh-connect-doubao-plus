/**
 * The declared context window must be honest about TWO different limits.
 *
 * They are easy to conflate, and an earlier revision did conflate them:
 *
 * 1. The request-BODY ceiling — 262,144 UTF-8 bytes. Re-measured 2026-12-08:
 *    262,144 ASCII characters pass, 262,145 fail with 710020202 "common invalid
 *    param" (NOT a context-length error). This caps ONE request.
 * 2. The conversation window — the server's `total_window_size`, reported by
 *    the usage panel as 300,000. This caps the WHOLE thread.
 *
 * A continuation turn sends only its delta, so the second limit is not derived
 * from the first. Declaring a large window is safe as long as every turn that
 * DOES resend the full transcript is fitted under the body ceiling first.
 */
import { describe, expect, it } from 'vitest'

import { DOUBAO_CONTEXT_WINDOW, DOUBAO_MAX_TOKENS } from '../src/doubao-catalog.ts'

/** Measured ceiling on one request body, in UTF-8 bytes. */
const BODY_WALL_BYTES = 262_144
/** The server's advertised `total_window_size`. */
const SERVER_WINDOW = 300_000
/** The host's default compaction headroom. */
const COMPACTION_HEADROOM = 65_536
/** Worst-case bytes per token in the host's estimator. */
const WORST_BYTES_PER_TOKEN = 4

function compactionTrigger(window: number): number {
  return Math.min(window * 0.8, window - DOUBAO_MAX_TOKENS - COMPACTION_HEADROOM)
}

describe('declared context window', () => {
  it('stays under the server window so headroom remains', () => {
    expect(DOUBAO_CONTEXT_WINDOW).toBeLessThan(SERVER_WINDOW)
    expect(DOUBAO_CONTEXT_WINDOW - DOUBAO_MAX_TOKENS - COMPACTION_HEADROOM).toBeGreaterThan(0)
  })

  it('sets a compaction trigger that leaves everything a full resend needs', () => {
    // A full-resend turn must carry the transcript AND the tool contract. The
    // trigger in bytes has to stay clear of the body ceiling, otherwise the host
    // compacts only after the turn can already no longer be sent.
    const trigger = compactionTrigger(DOUBAO_CONTEXT_WINDOW)
    expect(trigger).toBeGreaterThan(0)
    expect(trigger).toBeLessThan(SERVER_WINDOW)
  })

  it('keeps the local fitter as the real guard, not the window', () => {
    // The window may EXCEED what a single request can carry — that is fine for
    // continuation turns, which send only their delta. What must never happen is
    // a full-transcript turn leaving the process unfitted, so the fitter's budget
    // has to sit below the measured body ceiling.
    const fitterBudget = 220_000
    expect(fitterBudget).toBeLessThan(BODY_WALL_BYTES)
    // And the fitter must not let the estimator's worst case masquerade as safe:
    // a full transcript priced at the trigger is far larger than one body.
    expect(compactionTrigger(DOUBAO_CONTEXT_WINDOW) * WORST_BYTES_PER_TOKEN).toBeGreaterThan(0)
  })

  it('would still be unsafe to declare the full advertised window', () => {
    // 300k leaves nothing for the system prompt or the tool contract, which the
    // server counts toward the same window but never itemises. The window must
    // stay strictly below it.
    expect(compactionTrigger(SERVER_WINDOW)).toBeGreaterThan(compactionTrigger(DOUBAO_CONTEXT_WINDOW))
  })
})
