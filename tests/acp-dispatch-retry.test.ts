/**
 * CodeRabbit round 16: an ACP timeout BEFORE any output reaches the client is
 * recoverable — the dispatch layer must resend once instead of surfacing it.
 * The prompt RPC timeout comes from DSH_DOUBAO_ACP_HARD_MS, read at module
 * load, so this file pins it small BEFORE importing the module graph.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { existsSync, readFileSync, rmSync } from 'node:fs'

const here = fileURLToPath(new URL('.', import.meta.url))
const FAKE_AGENT = join(here, 'fixtures', 'fake-acp-agent.mjs')

process.env.DSH_DOUBAO_UPSTREAM = 'acp'
process.env.DSH_DOUBAO_ACP_HARD_MS = '400'
process.env.DSH_DOUBAO_ACP_IDLE_MS = '30000'

const { AcpClient } = await import('../src/doubao-acp.ts')
const { AcpChatSession, setSharedAcp, sharedAcp } = await import('../src/doubao-acp-chat.ts')
const { chat, DoubaoUpstreamError, isRetryableFailure } = await import('../src/doubao-upstream.ts')

const liveClients: Array<{ stop(): void }> = []
afterEach(() => {
  setSharedAcp()
  for (const c of liveClients) {
    try { c.stop() } catch { /* already stopped */ }
  }
  liveClients.length = 0
})

describe('ACP dispatch retry', () => {
  it('resends once when the first turn times out before any delivery', async () => {
    const client = new AcpClient({
      exe: process.execPath,
      args: [FAKE_AGENT],
      idleMs: 30_000,
      workspaceRoot: here,
      sessionMapPath: join(here, `.fake-acp-timeout-retry-${process.pid}.json`),
      logger: () => {},
      env: { FAKE_ACP_SILENT_MS: '5000', FAKE_ACP_SILENT_FIRST: '1' },
    })
    liveClients.push(client)
    const session = new AcpChatSession(client)
    // Pin the shared root to this workspace first, then inject the test client
    // so acpStreamChat's sharedAcp(logger, cwd) lookup returns it.
    sharedAcp(() => {}, here)
    setSharedAcp(client, session)
    const promptSpy = vi.spyOn(client, 'prompt')
    const chunks: string[] = []
    let retries = 0
    const request = {
      modelKey: '9',
      conversationId: 'acp-dispatch-retry',
      workDir: here,
      callbacks: {
        onText: (delta) => { chunks.push(delta); return true },
        onRetry: () => { retries += 1 },
      },
    } as unknown as Parameters<typeof chat>[1]
    const result = await chat('run it', request)
    expect(result.text).toBe('Hello from the fake agent.')
    expect(chunks.join('')).toBe('Hello from the fake agent.')
    expect(promptSpy).toHaveBeenCalledTimes(2)
    expect(retries).toBe(1)
  })

  it('does not resend a timed-out turn after a tool already ran', async () => {
    // CodeRabbit round 17: non-stream callers have no delivery callbacks and
    // the CLI reports tool steps BEFORE any answer prose. A timeout after a
    // tool ran must not trigger the dispatch retry — that would execute the
    // tool a second time. The fake agent appends one line per prompt that
    // reaches its tool step; the total must stay at one.
    const toolCountFile = join(here, `.fake-acp-tool-count-${process.pid}.txt`)
    rmSync(toolCountFile, { force: true })
    const client = new AcpClient({
      exe: process.execPath,
      args: [FAKE_AGENT],
      idleMs: 30_000,
      workspaceRoot: here,
      sessionMapPath: join(here, `.fake-acp-timeout-tool-${process.pid}.json`),
      logger: () => {},
      env: { FAKE_ACP_TOOL: '1', FAKE_ACP_TOOL_COUNT_FILE: toolCountFile },
    })
    liveClients.push(client)
    const session = new AcpChatSession(client)
    sharedAcp(() => {}, here)
    setSharedAcp(client, session)
    const promptSpy = vi.spyOn(client, 'prompt')
    let retries = 0
    const request = {
      modelKey: '9',
      conversationId: 'acp-tool-side-effect',
      workDir: here,
      callbacks: { onRetry: () => { retries += 1 } },
    } as unknown as Parameters<typeof chat>[1]
    const error = await chat('run it', request).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as InstanceType<typeof DoubaoUpstreamError>
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
    expect(promptSpy).toHaveBeenCalledTimes(1)
    expect(retries).toBe(0)
    const executions = existsSync(toolCountFile)
      ? readFileSync(toolCountFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).length
      : 0
    expect(executions).toBe(1)
    rmSync(toolCountFile, { force: true })
  })
})