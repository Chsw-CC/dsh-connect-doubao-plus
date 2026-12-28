/**
 * CodeRabbit round 16: an ACP timeout BEFORE any output reaches the client is
 * recoverable — the dispatch layer must resend once instead of surfacing it.
 * The prompt RPC timeout comes from DSH_DOUBAO_ACP_HARD_MS, read at module
 * load, so this file pins it small BEFORE importing the module graph.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

const here = fileURLToPath(new URL('.', import.meta.url))
const FAKE_AGENT = join(here, 'fixtures', 'fake-acp-agent.mjs')

process.env.DSH_DOUBAO_UPSTREAM = 'acp'
process.env.DSH_DOUBAO_ACP_HARD_MS = '400'
process.env.DSH_DOUBAO_ACP_IDLE_MS = '30000'

const { AcpClient } = await import('../src/doubao-acp.ts')
const { AcpChatSession, setSharedAcp, sharedAcp } = await import('../src/doubao-acp-chat.ts')
const { chat } = await import('../src/doubao-upstream.ts')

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
})