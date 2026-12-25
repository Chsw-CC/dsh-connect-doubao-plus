/**
 * Conversation continuity rules.
 *
 * The Harness is stateless: it resends the entire transcript every turn. Doubao
 * wants the opposite — one new message plus the thread id. So "is this the same
 * conversation?" has to be inferred, and the cost of getting it wrong is
 * asymmetric: a missed continuation is merely the old (stateless) behaviour,
 * while a WRONG continuation would append the user's next turn into somebody
 * else's thread. The rules below are therefore deliberately conservative.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConversationStore,
  SESSION_MAX_ENTRIES,
  SESSION_TTL_MS,
  continuationDelta,
  isContinuation,
  sessionKeyOf,
  type InboundMessage,
  type SessionState,
} from '../src/doubao-session.ts'

const temporaryDirectories: string[] = []

function bindingsFile(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-doubao-bindings-'))
  temporaryDirectories.push(directory)
  return join(directory, 'bindings.json')
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})
import { DoubaoUpstreamError, classifyDoubaoFailure, isInvalidParamFailure } from '../src/doubao-upstream.ts'
import { buildPrompt, fitPromptToByteBudget, overflowIfOversized } from '../src/doubao-shim.ts'
import { DOUBAO_CONTRACT_BUDGET_BYTES } from '../src/doubao-prompt.ts'

const first = { role: 'user', content: '第一句话' }

function state(messageCount = 1, conversationId = 'conv-1'): SessionState {
  return { conversationId, messageCount, at: Date.now() }
}

describe('710020202 — a continuation the server rejects', () => {
  it('is recognised as an invalid-param failure', () => {
    expect(isInvalidParamFailure(new DoubaoUpstreamError('common invalid param', 710020202))).toBe(true)
    expect(isInvalidParamFailure(new DoubaoUpstreamError('other', 710010702))).toBe(false)
    expect(isInvalidParamFailure(new Error('not upstream'))).toBe(false)
  })

  it('relabels an oversized prompt as a context overflow, not a param error', () => {
    // Same server code, two causes: only the body size tells them apart.
    // 256 KiB is the measured wall — 262,144 ASCII chars pass, 262,145 fail.
    const over = 'A'.repeat(262_145)
    const under = 'A'.repeat(262_144)
    const relabel = overflowIfOversized(new DoubaoUpstreamError('common invalid param', 710020202), over)
    expect(classifyDoubaoFailure(relabel as DoubaoUpstreamError)).toBe('context_overflow')
    expect(relabel).toBeInstanceOf(DoubaoUpstreamError)
    // At or below the ceiling the id explanation stands: the error is passed through.
    expect(overflowIfOversized(new DoubaoUpstreamError('common invalid param', 710020202), under))
      .toBeInstanceOf(DoubaoUpstreamError)
    // A different failure is never relabelled.
    expect(isInvalidParamFailure(overflowIfOversized(new DoubaoUpstreamError('x', 710010702), over))).toBe(false)
  })

  it('fits a transcript under the byte ceiling by dropping the oldest turns', () => {
    // 559 KB of transcript + a 139 KB tool contract is the shape that kept
    // failing: well under the token threshold, far over the 256 KiB wall.
    const turns = Array.from({ length: 200 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `第${i}轮：` + '这是一段较长的历史内容。'.repeat(70),
    }))
    const contract = 'x'.repeat(139_000)
    const fit = fitPromptToByteBudget(turns, contract)
    // The fitter budgets against the CAPPED contract (a 139 KB contract must not
    // be able to starve the transcript), so the prompt itself stays inside the
    // ceiling; whether the full contract can still be appended is the caller's
    // decision (the shim checks it and drops the contract when it cannot fit).
    const promptBytes = Buffer.byteLength(fit.prompt, 'utf8')
    expect(promptBytes).toBeLessThanOrEqual(220_000 - 8_192 - DOUBAO_CONTRACT_BUDGET_BYTES)
    expect(fit.dropped).toBeGreaterThan(0)
    // The turn being answered is never dropped.
    expect(fit.messages[fit.messages.length - 1]!.content).toContain('第199轮')
  })

  it('keeps the LONGEST suffix that fits, and returns its prompt', () => {
    // Every turn is 1 000 bytes, so the boundary is arithmetic rather than
    // vibes: one more turn must break the budget, and the returned prompt must
    // be exactly what buildPrompt would produce for those turns.
    const turn = 'A'.repeat(998)
    // 240 turns ≈ 240 KB: with the contract capped at 24 KB the budget is
    // ~188 KB, so this still overflows and exercises the drop path (120 turns
    // would now fit entirely, which is the point of the cap).
    const turns = Array.from({ length: 240 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: turn }))
    const contract = 'x'.repeat(120_000)
    const fit = fitPromptToByteBudget(turns, contract)
    const kept = Buffer.byteLength(buildPrompt(fit.messages), 'utf8')
    // The contract is capped, so the arithmetic budget uses the capped size.
    const budget = 220_000 - 8_192 - Math.min(contract.length, DOUBAO_CONTRACT_BUDGET_BYTES)
    expect(kept).toBeLessThanOrEqual(budget)
    // Minimality: putting back the newest DROPPED turn must break the budget,
    // otherwise the fitter dropped history it did not have to.
    expect(fit.dropped).toBeGreaterThan(0)
    const withOneMore = [turns[fit.dropped - 1]!, ...fit.messages]
    expect(Buffer.byteLength(buildPrompt(withOneMore), 'utf8')).toBeGreaterThan(budget)
    expect(fit.prompt).toBe(buildPrompt(fit.messages))
    expect(fit.messages[fit.messages.length - 1]!.content).toBe(turn)
  })

  it('leaves a transcript that already fits untouched', () => {
    const turns = [{ role: 'user', content: '你好' }]
    const fit = fitPromptToByteBudget(turns, '')
    expect(fit.dropped).toBe(0)
    expect(fit.truncated).toBe(false)
    expect(fit.messages).toHaveLength(1)
  })

  it('clips oversized multimodal text on a character boundary and keeps its newest usable turn', () => {
    const turns = [
      { role: 'user', content: 'old context' },
      { role: 'user', content: [{ type: 'text', text: '🌊'.repeat(80_000) + '结尾' }] },
      { role: 'assistant', content: '' },
    ]
    const fit = fitPromptToByteBudget(turns, '')
    const budget = 220_000 - 8_192
    expect(fit.truncated).toBe(true)
    expect(fit.dropped).toBe(1)
    expect(fit.prompt).toBe(buildPrompt(fit.messages))
    expect(fit.prompt).toMatch(/^🌊+结尾$/u)
    expect(Buffer.byteLength(fit.prompt ?? '')).toBeGreaterThan(budget - 4)
    expect(Buffer.byteLength(fit.prompt ?? '')).toBeLessThanOrEqual(budget)
  })

  it('keeps a thread far longer than the old 30 minutes', () => {
    // A dropped id costs a full transcript re-upload on the next turn, so
    // expiry only has to bound staleness — the shim re-issues a rejected id.
    expect(SESSION_TTL_MS).toBeGreaterThanOrEqual(7 * 24 * 60 * 60 * 1000)
    expect(SESSION_MAX_ENTRIES).toBeGreaterThanOrEqual(256)
  })

  it('evicts least-recently-used, not first-inserted', () => {
    const store = new ConversationStore(SESSION_TTL_MS, 2)
    store.remember('a', 'conv-a', 1)
    store.remember('b', 'conv-b', 1)
    // Touch 'a' so it is the most recent; 'b' is now the oldest.
    store.remember('a', 'conv-a', 2)
    store.remember('c', 'conv-c', 1)
    expect(store.get('a')?.conversationId).toBe('conv-a')
    expect(store.get('b')).toBeUndefined()
    expect(store.get('c')?.conversationId).toBe('conv-c')
  })
})

describe('sessionKeyOf', () => {
  it('is stable for the same opening message', () => {
    expect(sessionKeyOf([first])).toBe(sessionKeyOf([{ ...first }]))
  })

  it('changes when the opening message changes', () => {
    expect(sessionKeyOf([first])).not.toBe(sessionKeyOf([{ role: 'user', content: '另一个开头' }]))
  })

  it('ignores the system prompt, which is identical across unrelated chats', () => {
    const withSystem = [{ role: 'system', content: '你是助手' }, first]
    expect(sessionKeyOf(withSystem)).toBe(sessionKeyOf([first]))
    // …and two different system prompts must NOT be able to split one chat.
    const otherSystem = [{ role: 'system', content: '另一段系统提示' }, first]
    expect(sessionKeyOf(otherSystem)).toBe(sessionKeyOf(withSystem))
  })

  it('is undefined for an empty transcript', () => {
    expect(sessionKeyOf([])).toBeUndefined()
    expect(sessionKeyOf(undefined)).toBeUndefined()
  })
})

describe('isContinuation', () => {
  it('continues when the transcript grew', () => {
    const messages = [first, { role: 'assistant', content: '回答' }, { role: 'user', content: '追问' }]
    expect(isContinuation(messages, state(2))).toBe(true)
  })

  it('does NOT continue a re-run of the same turn (retry / regenerate)', () => {
    const messages = [first, { role: 'assistant', content: '回答' }]
    // Same length as the last turn: appending it would duplicate the turn
    // server-side, so this must start fresh.
    expect(isContinuation(messages, state(2))).toBe(false)
  })

  it('does NOT continue a shorter transcript', () => {
    expect(isContinuation([first], state(3))).toBe(false)
  })

  it('does not continue without a remembered conversation', () => {
    expect(isContinuation([first, { role: 'user', content: '追问' }], undefined)).toBe(false)
  })
})

describe('continuationDelta', () => {
  it('sends only the messages the server has not seen', () => {
    const messages = [first, { role: 'assistant', content: '回答' }, { role: 'user', content: '追问' }]
    expect(continuationDelta(messages, state(2))).toEqual([{ role: 'user', content: '追问' }])
  })

  it('clamps when the transcript shrank between turns', () => {
    expect(continuationDelta([first], state(9))).toEqual([])
  })
})

describe('ConversationStore', () => {
  it('remembers a thread and hands it back', () => {
    const store = new ConversationStore()
    store.remember('k', 'conv-9', 3)
    expect(store.get('k')?.conversationId).toBe('conv-9')
    expect(store.get('k')?.messageCount).toBe(3)
  })

  it('expires an idle conversation', () => {
    const store = new ConversationStore(1000)
    store.remember('k', 'conv-9', 3, 0)
    expect(store.get('k', 500)).toBeDefined()
    expect(store.get('k', 2000)).toBeUndefined()
  })

  it('ignores an empty conversation id', () => {
    const store = new ConversationStore()
    store.remember('k', '', 1)
    expect(store.get('k')).toBeUndefined()
  })

  it('forgets on demand (used when the server says the session is dead)', () => {
    const store = new ConversationStore()
    store.remember('k', 'conv-9', 1)
    store.forget('k')
    expect(store.get('k')).toBeUndefined()
  })

  it('keeps a conversation alive across a multi-day idle (7-day TTL)', () => {
    const store = new ConversationStore()
    store.remember('k', 'conv-9', 1, 0)
    expect(store.get('k', 6 * 60 * 60 * 1000)).toBeDefined()
    expect(store.get('k', 6 * 24 * 60 * 60 * 1000)).toBeDefined()
    expect(store.get('k', 8 * 24 * 60 * 60 * 1000)).toBeUndefined()
  })

  it('treats re-remembering as use, so eviction is least-recently-used', () => {
    const store = new ConversationStore(60_000, 2)
    store.remember('a', 'conv-a', 1)
    store.remember('b', 'conv-b', 1)
    store.remember('a', 'conv-a', 2)
    store.remember('c', 'conv-c', 1)
    expect(store.size).toBe(2)
    expect(store.get('a')?.messageCount).toBe(2)
    expect(store.get('b')).toBeUndefined()
  })

  it('evicts the oldest entry past its cap', () => {
    const store = new ConversationStore(60_000, 2)
    store.remember('a', 'conv-a', 1)
    store.remember('b', 'conv-b', 1)
    store.remember('c', 'conv-c', 1)
    expect(store.size).toBe(2)
    expect(store.get('a')).toBeUndefined()
    expect(store.get('c')?.conversationId).toBe('conv-c')
  })
})

describe('persisted bindings', () => {
  const messages = (turns: number): InboundMessage[] => Array.from({ length: turns }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `turn-${String(index)}`,
  }))

  it('continues the same thread after a restart', () => {
    const file = bindingsFile()
    const before = messages(2)
    const first = new ConversationStore(SESSION_TTL_MS, SESSION_MAX_ENTRIES, file)
    first.remember('a'.repeat(32), 'conv-1', before.length + 1, Date.now(), before)
    first.flush()

    const after = messages(4)
    const reopened = new ConversationStore(SESSION_TTL_MS, SESSION_MAX_ENTRIES, file)
    const state = reopened.get('a'.repeat(32), Date.now(), after)
    expect(state?.conversationId).toBe('conv-1')
    expect(state?.messageCount).toBe(3)
    expect(state?.accountId).toBeUndefined()
    // The file holds no message text, only hashes.
    expect(readFileSync(file, 'utf8')).not.toContain('turn-0')
  })

  it('persists the account that last served the thread', () => {
    const file = bindingsFile()
    const before = messages(2)
    const first = new ConversationStore(SESSION_TTL_MS, SESSION_MAX_ENTRIES, file)
    first.remember('e'.repeat(32), 'conv-e', before.length + 1, Date.now(), before, 'acct-b')
    first.flush()

    const reopened = new ConversationStore(SESSION_TTL_MS, SESSION_MAX_ENTRIES, file)
    expect(reopened.get('e'.repeat(32), Date.now(), messages(4))?.accountId).toBe('acct-b')
  })

  it('drops a binding whose transcript prefix differs, even with the same opening', () => {
    const file = bindingsFile()
    const first = new ConversationStore(SESSION_TTL_MS, SESSION_MAX_ENTRIES, file)
    first.remember('b'.repeat(32), 'conv-2', 3, Date.now(), messages(2))
    first.flush()

    const changed = messages(4)
    changed[1] = { role: 'assistant', content: 'a different answer' }
    const reopened = new ConversationStore(SESSION_TTL_MS, SESSION_MAX_ENTRIES, file)
    expect(reopened.get('b'.repeat(32), Date.now(), changed)).toBeUndefined()
    expect(reopened.size).toBe(0)
  })

  it('ignores an invalid persisted account id without losing other bindings', () => {
    const file = bindingsFile()
    const store = new ConversationStore(SESSION_TTL_MS, SESSION_MAX_ENTRIES, file)
    store.remember('a'.repeat(32), 'old', 1, Date.now(), messages(1), 'bad\nid')
    store.remember('b'.repeat(32), 'new', 1, Date.now(), messages(1), 'good-id')
    store.flush()
    const reopened = new ConversationStore(SESSION_TTL_MS, SESSION_MAX_ENTRIES, file)
    expect(reopened.get('a'.repeat(32))?.accountId).toBeUndefined()
    expect(reopened.get('b'.repeat(32))?.accountId).toBe('good-id')
  })

  it('discards a corrupt file instead of refusing to start', () => {
    const file = bindingsFile()
    writeFileSync(file, '{not json', 'utf8')
    const store = new ConversationStore(SESSION_TTL_MS, SESSION_MAX_ENTRIES, file)
    expect(store.size).toBe(0)
    store.remember('c'.repeat(32), 'conv-3', 1)
    store.flush()
    expect(readFileSync(file, 'utf8')).toContain('conv-3')
  })

  it('does not write anything when no file is configured', () => {
    const store = new ConversationStore()
    store.remember('d'.repeat(32), 'conv-4', 1)
    store.flush()
    expect(store.size).toBe(1)
  })
})
