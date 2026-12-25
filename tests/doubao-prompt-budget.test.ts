/**
 * Regression tests for the prompt byte budget.
 *
 * The reported failure: a DSH request declaring many tools produced a tool
 * contract large enough to consume the whole request budget, so
 * `fitPromptToByteBudget` clipped every turn to nothing and the shim answered
 * 400 "no usable message content" even though the user had typed a sentence.
 */
import { describe, expect, it } from 'vitest'

import {
  DOUBAO_BODY_SAFETY_BYTES,
  DOUBAO_CONTRACT_BUDGET_BYTES,
  DOUBAO_PROMPT_BUDGET_BYTES,
  fitPromptToByteBudget,
} from '../src/doubao-prompt.ts'
import { buildToolContract } from '../src/doubao-tools.ts'

/** A tool set big enough to have starved the budget before the cap. */
function hugeToolSet(): Array<Record<string, unknown>> {
  return Array.from({ length: 120 }, (_, index) => ({
    type: 'function',
    function: {
      name: `tool_number_${index}`,
      description: '一个用于占据字节预算的工具描述'.repeat(6),
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 24 }, (__, j) => [`field_${j}`, { type: 'string', description: '字段说明'.repeat(8) }]),
        ),
        required: Array.from({ length: 24 }, (__, j) => `field_${j}`),
      },
    },
  }))
}

describe('fitPromptToByteBudget under a starving tool contract', () => {
  it('builds a contract far larger than the prompt budget', () => {
    const contract = buildToolContract(hugeToolSet() as never)
    expect(Buffer.byteLength(contract, 'utf8')).toBeGreaterThan(DOUBAO_PROMPT_BUDGET_BYTES)
  })

  it('still returns a usable prompt when the contract exceeds the budget', () => {
    const contract = buildToolContract(hugeToolSet() as never)
    const fit = fitPromptToByteBudget(
      [{ role: 'user', content: '帮我看看当前目录有哪些文件' }],
      contract,
    )
    expect(fit.prompt.trim()).not.toBe('')
    expect(fit.prompt).toContain('帮我看看当前目录有哪些文件')
    // The whole request must stay inside the declared ceiling.
    expect(Buffer.byteLength(fit.prompt, 'utf8')).toBeLessThanOrEqual(DOUBAO_PROMPT_BUDGET_BYTES)
  })

  it('keeps the newest turns and reports what it dropped', () => {
    const messages = [
      { role: 'system', content: 'x'.repeat(120_000) },
      { role: 'user', content: 'y'.repeat(120_000) },
      { role: 'user', content: '最新的一句话' },
    ]
    const fit = fitPromptToByteBudget(messages, 'c'.repeat(200_000))
    expect(fit.prompt).toContain('最新的一句话')
    expect(fit.dropped).toBeGreaterThan(0)
    expect(Buffer.byteLength(fit.prompt, 'utf8')).toBeLessThanOrEqual(DOUBAO_PROMPT_BUDGET_BYTES)
  })

  it('the contract cap leaves room for the transcript', () => {
    // budget = total - safety - min(contract, cap); the cap must leave a
    // substantial share of the request for actual content.
    const room = DOUBAO_PROMPT_BUDGET_BYTES - DOUBAO_BODY_SAFETY_BYTES - DOUBAO_CONTRACT_BUDGET_BYTES
    expect(room).toBeGreaterThan(DOUBAO_PROMPT_BUDGET_BYTES / 2)
  })
})
