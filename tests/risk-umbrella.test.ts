import { describe, expect, it } from 'vitest'
import {
  DoubaoUpstreamError,
  classifyDoubaoFailure,
  describeDoubaoFailure,
  isRiskChallengeFailure,
} from '../src/doubao-upstream.ts'

const CODE_RATE_LIMITED = 710022004

/**
 * 710022004 is the risk-control UMBRELLA code. Only the graded decision
 * ({type:'verify', subtype:'slide'}) means a slider; a bare code is upstream
 * throttling. Collapsing the two sent users to a challenge nobody asked for.
 */
describe('710022004 is split by graded evidence', () => {
  it('treats a graded slider as a challenge', () => {
    const slider = new DoubaoUpstreamError('滑块', CODE_RATE_LIMITED, true)
    expect(isRiskChallengeFailure(slider)).toBe(true)
    expect(classifyDoubaoFailure(slider)).toBe('rate_limited')
  })

  it('treats a bare code as upstream throttling, not a challenge', () => {
    const throttled = new DoubaoUpstreamError('限流', CODE_RATE_LIMITED)
    expect(isRiskChallengeFailure(throttled)).toBe(false)
    expect(classifyDoubaoFailure(throttled)).toBe('throttled')
  })

  it('never lets the local cooldown read as a challenge', () => {
    const local = new DoubaoUpstreamError('冷却', CODE_RATE_LIMITED, true, { kind: 'rate_limited', local: true })
    expect(isRiskChallengeFailure(local)).toBe(false)
  })

  it('does not send a throttled turn to the slider command', () => {
    const throttled = new DoubaoUpstreamError('限流', CODE_RATE_LIMITED)
    expect(describeDoubaoFailure(throttled)).not.toContain('--verify')
  })
})
