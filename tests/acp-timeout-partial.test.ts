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
    // CodeRabbit round 18: use the hold-answer fixture with NO tool activity
    // so this test isolates the delivered-reasoning guard — FAKE_ACP_TOOL also
    // sets sawToolActivity and would keep the test green even if the
    // clientSawOutput truncation branch were removed. The onThinking callback
    // mirrors the STREAMING shim and must actually receive the thought text.
    const client = makeClient({ FAKE_ACP_HOLD_ANSWER: '1' }, 'delivered')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const thinking: string[] = []
    const error = await acpStreamChat(
      'run it',
      {
        modelKey: '9', workDir: here, client, session,
        callbacks: {
          onThinking: (piece: string) => {
            thinking.push(piece)
            return true
          },
        },
      },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(thinking.join('').trim()).not.toBe('')
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as InstanceType<typeof DoubaoUpstreamError>
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
  })

  it('marks a timeout after onAccepted reported a flush as truncated', async () => {
    // CodeRabbit round 21: onAccepted can flush buffered prose too. Its
    // reported write must set clientSawOutput even when onText/onThinking
    // return false or are absent.
    const client = makeClient({ FAKE_ACP_HOLD_ANSWER: '1' }, 'accepted-flush')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const error = await acpStreamChat(
      'run it',
      {
        modelKey: '9', workDir: here, client, session,
        callbacks: {
          onAccepted: () => true,
          onThinking: () => false,
        },
      },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as InstanceType<typeof DoubaoUpstreamError>
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
  })

  it('keeps a non-stream timeout retryable even after local buffers filled', async () => {
    // CodeRabbit rounds 14/17: the non-stream shim path passes NO onText /
    // onThinking — the result object is the only delivery, and it never
    // happens on a failed turn. Hold-answer mode fills the local reasoning and
    // content buffers WITHOUT tool activity, so the retry stands.
    const client = makeClient({ FAKE_ACP_HOLD_ANSWER: '1' }, 'buffered')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const error = await acpStreamChat(
      'run it',
      { modelKey: '9', workDir: here, client, session },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as InstanceType<typeof DoubaoUpstreamError>
    expect(failure.truncated).toBe(false)
    expect(isRetryableFailure(failure)).toBe(true)
  })

  it('does not retry a non-stream timeout after tool activity', async () => {
    // CodeRabbit round 17: a tool already ran its side effects before the
    // timeout even though no answer was delivered. Resending the turn would
    // execute the tool again, so the failure must not stay retryable.
    const client = makeClient({ FAKE_ACP_TOOL: '1' }, 'tool-side-effect')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const error = await acpStreamChat(
      'run it',
      { modelKey: '9', workDir: here, client, session },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as InstanceType<typeof DoubaoUpstreamError>
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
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
    const failure = error as InstanceType<typeof DoubaoUpstreamError>
    expect(failure.truncated).toBe(false)
    expect(failure.rateLimited).toBe(false)
    expect(classifyDoubaoFailure(failure)).not.toBe('rate_limited')
    expect(isRetryableFailure(failure)).toBe(true)
  })

  it('drains a cancelled turn\'s late updates before a retry reuses the session', async () => {
    // CodeRabbit round 24: the fake agent flushes one distinctive old-turn
    // update 60ms AFTER the cancel notification (a real CLI may do the same —
    // ACP v1 allows updates between the cancel notification and its effect).
    // The first turn times out; its finally cancels and DRAINS the session's
    // update stream under the lock, so the retry — a second acpStreamChat on
    // the same session, whose listener filters by sessionId only — cannot pick
    // the late update into its content. SLOW mode spreads the retry's chunks
    // out so the late update would reliably land inside its window if the drain
    // were removed (then the answer would contain LATE-LEAK).
    const client = makeClient({ FAKE_ACP_LATE_UPDATE: '1', FAKE_ACP_SLOW: '1' }, 'drain')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    // First turn: holds, times out at the pinned 500ms RPC budget.
    const first = await acpStreamChat(
      'run it',
      { modelKey: '9', workDir: here, client, session, conversationId: 'drain-conv' },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(first).toBeInstanceOf(DoubaoUpstreamError)
    // Retry on the same session: must complete with ONLY the fresh answer.
    const chunks: string[] = []
    const result = await acpStreamChat(
      'run it',
      {
        modelKey: '9', workDir: here, client, session, conversationId: 'drain-conv',
        callbacks: { onText: (delta) => { chunks.push(delta); return true } },
      },
      DoubaoUpstreamError,
    )
    expect(result.text).toBe('Hello from the fake agent.')
    expect(chunks.join('')).toBe('Hello from the fake agent.')
    expect(chunks.join('')).not.toContain('LATE-LEAK')
  })

  it('drains a late update arriving beyond the quiet window before a retry', async () => {
    // CodeRabbit round 25: the fake agent flushes the old-turn update 250ms
    // after the cancel — BEYOND the 150ms quiet window a fixed-window drain
    // would use. Such a drain ends at 150ms (no updates yet) and leaks the
    // update into the retry. The completion-signal drain waits for the agent's
    // late 'cancelled' prompt response (which the agent sends right after the
    // update), so the update is still received and discarded before the retry
    // subscribes. Without waitForLateSettle this test fails (LATE-LEAK leaks).
    const client = makeClient({
      FAKE_ACP_LATE_UPDATE: '1',
      FAKE_ACP_LATE_UPDATE_DELAY_MS: '250',
      FAKE_ACP_SLOW: '1',
    }, 'drain-late')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const first = await acpStreamChat(
      'run it',
      { modelKey: '9', workDir: here, client, session, conversationId: 'drain-late-conv' },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(first).toBeInstanceOf(DoubaoUpstreamError)
    const chunks: string[] = []
    const result = await acpStreamChat(
      'run it',
      {
        modelKey: '9', workDir: here, client, session, conversationId: 'drain-late-conv',
        callbacks: { onText: (delta) => { chunks.push(delta); return true } },
      },
      DoubaoUpstreamError,
    )
    expect(result.text).toBe('Hello from the fake agent.')
    expect(chunks.join('')).toBe('Hello from the fake agent.')
    expect(chunks.join('')).not.toContain('LATE-LEAK')
  })

  it('does not treat an unconfirmed cancellation as a retryable timeout', async () => {
    // CodeRabbit round 26: the fake agent delays its 'cancelled' response 1500ms
    // past the cancel — BEYOND the 1000ms drain window. The drain times out
    // WITHOUT confirming the old turn's end, so the timeout must be non-retryable:
    // a dispatch retry reusing this session (its listener filters by sessionId
    // only) could pick up the old turn's trailing updates. Without the
    // confirmation check this 504 would stay retryable and the session-reusing
    // retry would fire into a possibly-contaminated session.
    const client = makeClient({
      FAKE_ACP_LATE_UPDATE: '1',
      FAKE_ACP_LATE_UPDATE_DELAY_MS: '1500',
    }, 'drain-unconfirmed')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const error = await acpStreamChat(
      'run it',
      { modelKey: '9', workDir: here, client, session, conversationId: 'drain-unconfirmed-conv' },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as InstanceType<typeof DoubaoUpstreamError>
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
  })

  it('settles the drain only on the timed-out prompt response, not another RPC', async () => {
    // CodeRabbit round 27 (finding 6): a late response to a CONFIG RPC
    // (session/set_config_option) must not confirm the prompt's cancellation —
    // only a session/prompt response is registered as a drain-settling prompt.
    // The fake agent holds both responses; releasing the config response first
    // must leave the drain waiting, releasing the prompt response settles it.
    const client = makeClient(
      { FAKE_ACP_HOLD_METHODS: 'session/set_config_option,session/prompt' },
      'settle-cfg',
    )
    liveClients.push(client)
    // Start the subprocess first: request() rejects outright with
    // '豆包 CLI 进程不可用' while no child exists, which would skip the
    // timeout registration this test exercises.
    await client.newSession(here)
    const sid = 'fake-session-1'
    const cfg = await client
      .request('session/set_config_option', { sessionId: sid, configId: 'effort', value: '3' }, 150)
      .catch((caught: unknown) => caught)
    expect((cfg as Error).message).toContain('没有完成')
    const prompt = await client.prompt(sid, 'run', 250).catch((caught: unknown) => caught)
    expect((prompt as Error).message).toContain('没有完成')
    const settleDone = client.waitForLateSettle(sid, 1500)
    let settled: boolean | undefined
    void settleDone.then((value) => { settled = value })
    // Release the CONFIG response: a late response, but NOT a prompt's — the
    // drain must keep waiting.
    client.notify('test/release', { releaseMethod: 'session/set_config_option' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(settled).toBeUndefined()
    // Release the PROMPT response: this one settles the drain.
    client.notify('test/release', { releaseMethod: 'session/prompt' })
    await expect(settleDone).resolves.toBe(true)
  })

  it('wakes a drain only for the current prompt, not an older timed-out one', async () => {
    // CodeRabbit round 27 (finding 5): prompt A times out unconfirmed; prompt B
    // then also times out and its drain waits. A's LATE response must not
    // confirm B's cancellation — only B's own response may settle it.
    const client = makeClient({ FAKE_ACP_HOLD_METHODS: 'session/prompt' }, 'settle-old')
    liveClients.push(client)
    // Start the subprocess first (request() rejects while no child exists).
    await client.newSession(here)
    const sid = 'fake-session-1'
    // A: times out; its short drain window expires unconfirmed.
    await client.prompt(sid, 'A', 150).catch(() => undefined)
    expect(await client.waitForLateSettle(sid, 150)).toBe(false)
    // B: times out, registers as the CURRENT prompt; its drain waits.
    await client.prompt(sid, 'B', 200).catch(() => undefined)
    const settleDone = client.waitForLateSettle(sid, 1500)
    let settled: boolean | undefined
    void settleDone.then((value) => { settled = value })
    // Release A's response first: an OLD prompt's response must NOT wake B's drain.
    client.notify('test/release', { releaseMethod: 'session/prompt' })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(settled).toBeUndefined()
    // Release B's response: the current prompt's own response settles it.
    client.notify('test/release', { releaseMethod: 'session/prompt' })
    await expect(settleDone).resolves.toBe(true)
  })

  it('records a tool event arriving during the drain as a side effect', async () => {
    // CodeRabbit round 28: the main output listener is removed before the
    // cancel + drain (late TEXT must not re-enter the output callbacks), but a
    // tool executing right at the timeout boundary emits its tool_call AFTER
    // that. Forgetting it would let the dispatch retry re-run the tool. The
    // drain's side-effect-only listener records the late tool event, so the
    // confirmed timeout becomes a truncated answer (non-retryable) — without
    // the listener the confirmed cancellation keeps the 504 retryable.
    const client = makeClient({ FAKE_ACP_LATE_UPDATE: '1', FAKE_ACP_LATE_KIND: 'tool' }, 'drain-tool')
    liveClients.push(client)
    const session = new AcpChatSession(client)
    const error = await acpStreamChat(
      'run it',
      { modelKey: '9', workDir: here, client, session, conversationId: 'drain-tool-conv' },
      DoubaoUpstreamError,
    ).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(DoubaoUpstreamError)
    const failure = error as InstanceType<typeof DoubaoUpstreamError>
    expect(failure.truncated).toBe(true)
    expect(isRetryableFailure(failure)).toBe(false)
  })
})