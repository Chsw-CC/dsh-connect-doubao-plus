/**
 * CodeRabbit PR #33: once a turn has delivered content or reasoning, a
 * mid-turn timeout is a TRUNCATED answer — the shim must not auto-retry a
 * half-seen turn (a retry opens a new thread and duplicates visible output).
 * The prompt RPC timeout comes from DSH_DOUBAO_ACP_HARD_MS, read at module
 * load, so this file pins it small BEFORE importing the module graph.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const here = fileURLToPath(new URL('.', import.meta.url))
const FAKE_AGENT = join(here, 'fixtures', 'fake-acp-agent.mjs')

process.env.DSH_DOUBAO_ACP_HARD_MS = '500'

const { AcpClient } = await import('../src/doubao-acp.ts')
const { AcpChatSession, acpStreamChat } = await import('../src/doubao-acp-chat.ts')
const {
  DoubaoUpstreamError,
  classifyDoubaoFailure,
  isRetryableFailure,
} = await import('../src/doubao-upstream.ts')

const liveClients: Array<{ stop(): void }> = []
afterEach(() => {
  for (const c of liveClients) {
    try { c.stop() } catch { /* already stopped */ }
  }
  liveClients.length = 0
})

function makeClient(env: Record<string, string>, suffix: string): InstanceType<typeof AcpClient> {
  return new AcpClient({
    exe: process.execPath,
    args: [FAKE_AGENT],
    idleMs: 30_000,
    workspaceRoot: here,
    sessionMapPath: join(here, `.fake-acp-timeout-${suffix}-${process.pid}.json`),
    logger: () => {},
    env,
  })
}

describe('acpStreamChat timeout partial-answer contract', () => {
  it('marks a timeout after delivered reasoning as truncated, not retryable', async () => {
    // Tool mode: the fake agent emits a thought chunk, then holds the answer
    // until `test/release`. The 500ms RPC timer fires first. The onThinking
    // callback mirrors the STREAMING shim — the reasoning really reached the
    // client, so a retry would duplicate visible output (CodeRabbit round 14:
    // without the callback the local buffer alone must NOT block the retry).
    const client = makeClient({ FAKE_ACP_TOOL: '1' }, 'delivered')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const error = await acpStreamChat(
      'run it',
      { modelKey: '9', workDir: here, client, session, callbacks: { onThinking: () => true } },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
  })

  it('keeps a non-stream timeout retryable even after local buffers filled', async () => {
    // CodeRabbit round 14: the non-stream shim path passes NO onText /
    // onThinking — the result object is the only delivery, and it never
    // happens on a failed turn. The local buffers must not block the retry.
    const client = makeClient({ FAKE_ACP_TOOL: '1' }, 'nonstream')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const error = await acpStreamChat(
      'run it',
      { modelKey: '9', workDir: here, client, session },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.truncated).toBe(false)
    expect(isRetryableFailure(failure)).toBe(true)
  })

  it('keeps a timeout before any delivery a retryable 504, not a risk hit', async () => {
    // Silent mode: nothing is emitted before the RPC timer fires.
    const client = makeClient({ FAKE_ACP_SILENT_MS: '5000' }, 'silent')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const error = await acpStreamChat(
      'run it',
      { modelKey: '9', workDir: here, client, session },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as DoubaoUpstreamError
    expect(failure.truncated).toBe(false)
    expect(failure.rateLimited).toBe(false)
    expect(classifyDoubaoFailure(failure)).not.toBe('rate_limited')
    expect(isRetryableFailure(failure)).toBe(true)
  })
})