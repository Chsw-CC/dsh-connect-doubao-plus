/**
 * Benchmarks for the per-turn hot paths.
 *
 *   npm run bench
 *
 * Kept out of `npm test`: a benchmark that runs on every commit is a flaky
 * gate, and these numbers only matter when someone is deliberately changing a
 * hot path.
 */
import { bench, describe } from 'vitest'

import { buildPrompt, fitPromptToByteBudget } from '../src/doubao-shim.ts'
import { collectBlocks, createBlockCollectState, parseFrames } from '../src/doubao-upstream.ts'
import { estimateToolsTokens, resolveChatUsage } from '../src/doubao-tokens.ts'
import { sessionKeyOf } from '../src/doubao-session.ts'

const filler = '这是一段用于压测的中文说明文字，包含代码片段 `const x = 1` 与英文 prose mixed together。'.repeat(18)
const messages: Array<{ role: string; content: string }> = []
for (let i = 0; i < 240; i += 1) {
  messages.push({ role: i % 3 === 0 ? 'user' : 'assistant', content: `${filler} #${String(i)}` })
}
messages.push({ role: 'user', content: '最后一问：把上面的结论压成一句话。' })
/** Stands in for the ~139 KB tool contract appended after the transcript. */
const contract = 'x'.repeat(120_000)

const frames = Array.from({ length: 600 }, (_, i) =>
  `id: ${String(i)}\nevent: STREAM_CHUNK\ndata: {"message":{"content":{"content_block":[{"block_type":10000,"content":{"text":"片段 ${String(i)} "}}]}}}\n\n`,
).join('')

describe('transcript', () => {
  bench('buildPrompt (240 messages)', () => {
    buildPrompt(messages)
  })

  bench('fitPromptToByteBudget (over budget)', () => {
    fitPromptToByteBudget(messages, contract)
  })

  bench('fitPromptToByteBudget (fits)', () => {
    fitPromptToByteBudget(messages.slice(-3), '')
  })
})

describe('stream', () => {
  bench('parseFrames (600 frames)', () => {
    parseFrames(frames)
  })

  const state = createBlockCollectState()
  bench('collectBlocks (one block)', () => {
    collectBlocks(
      { content: { content_block: [{ block_type: 10000, content: { text: 'hello world 你好' } }] } },
      { answer: [], thinking: [], images: [] },
      state,
    )
  })
})

describe('turn pipeline', () => {
  // Exactly what the shim walks before it posts: identify the conversation,
  // fit the transcript under the byte ceiling, price the tools, price the turn.
  bench('pre-request pipeline (240 messages, 131 tools)', () => {
    sessionKeyOf(messages)
    const fit = fitPromptToByteBudget(messages, contract)
    const prompt = fit.prompt ?? buildPrompt(fit.messages)
    const toolsTokens = estimateToolsTokens(tools)
    resolveChatUsage({ messages, tools, answerText: prompt.slice(0, 40), reasoningText: 'thinking…' })
    void toolsTokens
  })
})

describe('usage', () => {
  bench('resolveChatUsage (240 messages)', () => {
    resolveChatUsage({ messages, answerText: 'ok', reasoningText: 'thinking…' })
  })
})

/* ---------- tool contract ---------- */

import { buildToolContract } from '../src/doubao-tools.ts'

const schema = (name: string) => ({
  type: 'function' as const,
  function: {
    name,
    description: `${name} 用于在本地工作区执行一项操作，参数遵循 JSON Schema。`.repeat(3),
    parameters: {
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`arg${String(i)}`, { type: 'string', description: '参数说明'.repeat(6) }])),
      required: ['arg0'],
    },
  },
})
const tools = Array.from({ length: 131 }, (_, i) => schema(`tool_${String(i)}`))

describe('tool contract', () => {
  bench('buildToolContract (131 schemas)', () => {
    buildToolContract(tools)
  })

  bench('JSON.stringify(tools) (131 schemas)', () => {
    JSON.stringify(tools)
  })

  bench('estimateToolsTokens (131 schemas)', () => {
    estimateToolsTokens(tools)
  })
})
