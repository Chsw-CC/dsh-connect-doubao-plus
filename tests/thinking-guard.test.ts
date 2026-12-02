/**
 * The reasoning guard must only speak when the stream has genuinely stopped
 * saying anything new, and must stay quiet on healthy reasoning.
 *
 * The loop fixture mimics the real pathology: the same sentence repeated for
 * thousands of characters, which is what a stuck 深度思考 turn looks like.
 */
import { describe, expect, it } from 'vitest'
import { createThinkingLoopGuard, thinkingGuardEnabled } from '../src/doubao-thinking-guard.ts'

/** One looping "line" — long enough that the window ratio is clear-cut. */
const LOOP_LINE = 'Let me write the answer now.\n'

describe('thinking loop guard', () => {
  it('trips once on a sustained repetition and reports diagnostics', () => {
    const guard = createThinkingLoopGuard()
    let trips = 0
    // Feed in small deltas, the way the SSE stream arrives.
    for (let i = 0; i < 200; i += 1) {
      if (guard.observe(LOOP_LINE)) trips += 1
    }
    expect(trips).toBe(1)
    expect(guard.detected).toBe(true)
    expect(guard.diagnostics?.distinctCharRatio).toBeLessThan(0.35)
    expect(guard.diagnostics?.runChars).toBeGreaterThanOrEqual(2000)
  })

  it('leaves healthy reasoning untouched', () => {
    const guard = createThinkingLoopGuard()
    for (let i = 0; i < 200; i += 1) {
      expect(guard.observe('步骤 ' + i + '：比较第 ' + i + ' 项与其余各项的大小关系并记录结论。\n')).toBe(false)
    }
    expect(guard.detected).toBe(false)
  })

  it('resets the run when the text recovers, so an early wobble is not cut', () => {
    const guard = createThinkingLoopGuard()
    // A short burst of repetition (well under minLoopChars) …
    for (let i = 0; i < 20; i += 1) guard.observe(LOOP_LINE)
    // … then genuinely new content, which must clear the run counter.
    for (let i = 0; i < 60; i += 1) guard.observe('新的分析段落 ' + i + '：这一段与之前完全不同，用来打断重复。\n')
    expect(guard.detected).toBe(false)
  })

  it('can be disabled with an explicit falsy flag', () => {
    expect(thinkingGuardEnabled(undefined)).toBe(true)
    expect(thinkingGuardEnabled('1')).toBe(true)
    expect(thinkingGuardEnabled('0')).toBe(false)
    expect(thinkingGuardEnabled('off')).toBe(false)
    expect(thinkingGuardEnabled(' false ')).toBe(false)
  })
})
