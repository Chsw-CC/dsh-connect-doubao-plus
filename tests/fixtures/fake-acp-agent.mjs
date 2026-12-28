/**
 * Fake ACP agent for integration tests.
 *
 * Speaks the subset of the ACP JSON-RPC stdio protocol that AcpClient drives,
 * so tests/doubao-acp-integration.test.ts can exercise the real subprocess
 * lifecycle, line framing, streaming updates, and cancellation without a real
 * Doubao CLI or account. Spawned as `node fake-acp-agent.mjs`.
 *
 * Behaviour:
 *   initialize            -> agentInfo + capabilities
 *   session/new           -> a sessionId + a model list + config options
 *   session/load          -> the same sessionId (already-open short-circuit)
 *   session/set_config_option -> echo ok
 *   session/prompt        -> emit a thought chunk immediately, then message
 *                            chunks (slow mode delays each), then end_turn.
 *   session/cancel        -> resolve the pending prompt with stopReason
 *                            'cancelled' and stop emitting.
 *
 * Set FAKE_ACP_SLOW=1 to delay message chunks (cancellation tests).
 */
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'

const slow = process.env.FAKE_ACP_SLOW === '1'
// Emit tool_call / tool_call_update / plan updates mid-turn so integration
// tests can assert the step formatter surfaces them as reasoning lines.
const toolMode = process.env.FAKE_ACP_TOOL === '1'
// Tool execution counter: one line appended per prompt that reaches the tool
// step, so a dispatch-layer test can prove a retry did not re-run the tool.
const toolCountFile = process.env.FAKE_ACP_TOOL_COUNT_FILE
// Hold-answer mode: emit a message chunk then wait (no tool activity), so a
// non-stream caller fills local buffers without any client delivery or side effect.
const holdAnswer = process.env.FAKE_ACP_HOLD_ANSWER === '1'
// Mid-turn delivery tests: in tool mode the fake agent holds the answer
// until the client sends a `test/release` notification, so a test can prove
// tool steps arrive BEFORE the answer instead of being buffered to the end.
let releaseWaiter = null
const silentMs = Number(process.env.FAKE_ACP_SILENT_MS ?? '0') || 0
const silentFirst = process.env.FAKE_ACP_SILENT_FIRST === '1'
let promptCount = 0
let cancelled = false
let pendingPromptId = null

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (line.trim() === '') return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = msg
  const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
  const notify = (method2, params2) => send({ jsonrpc: '2.0', method: method2, params: params2 })

  if (id === undefined) {
    // Client notification (e.g. session/cancel).
    if (method === 'session/cancel') {
      cancelled = true
      if (pendingPromptId !== null) {
        const pid = pendingPromptId
        pendingPromptId = null
        send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'cancelled' } })
      }
    }
    if (method === 'test/release' && releaseWaiter !== null) {
      const resolve = releaseWaiter
      releaseWaiter = null
      resolve()
    }
    return
  }

  switch (method) {
    case 'initialize':
      send({ jsonrpc: '2.0', id, result: {
        protocolVersion: 1,
        agentInfo: { name: 'fake-doubao', version: '0.0.0-test' },
        agentCapabilities: { loadSession: true },
        authMethods: [],
      } })
      break
    case 'session/new':
      send({ jsonrpc: '2.0', id, result: {
        sessionId: 'fake-session-1',
        models: {
          currentModelId: '9',
          availableModels: [
            { modelId: '9', name: 'Auto' },
            { modelId: 'person-deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
          ],
        },
        configOptions: [
          { id: 'model', type: 'select', currentValue: '9' },
          { id: 'effort', type: 'select', currentValue: 'high' },
        ],
      } })
      break
    case 'session/load':
      send({ jsonrpc: '2.0', id, result: { sessionId: params?.sessionId ?? 'fake-session-1' } })
      break
    case 'session/set_config_option':
    case 'session/set_mode':
      send({ jsonrpc: '2.0', id, result: { configOptions: [] } })
      break
    case 'session/prompt': {
      const sessionId = params?.sessionId
      pendingPromptId = id
      cancelled = false
      promptCount += 1
      if (silentMs > 0 && (!silentFirst || promptCount === 1)) {
        // Silent generation / tool execution: no updates at all until the turn ends.
        setTimeout(() => {
          if (!cancelled && pendingPromptId === id) {
            pendingPromptId = null
            send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
          }
        }, silentMs)
        break
      }
      const emit = async () => {
        // Thought chunk arrives immediately (so a mid-turn abort still sees it).
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking… ' } },
        })
        if (toolMode) {
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'tool_call', toolCallId: 'fake-1', title: 'Bash', kind: 'execute', status: 'in_progress' },
          })
          // A repeat in the same state must be deduped by the formatter.
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'fake-1', status: 'in_progress' },
          })
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'fake-1', status: 'completed' },
          })
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'plan', entries: [
              { content: '检查仓库', status: 'completed' },
              { content: '运行测试', status: 'in_progress' },
            ] },
          })
          if (toolCountFile) appendFileSync(toolCountFile, '1\n')
          // Hold the answer until released. The safety timeout keeps a broken
          // test from hanging the suite forever.
          await Promise.race([
            new Promise((resolve) => { releaseWaiter = resolve }),
            new Promise((resolve) => setTimeout(resolve, 10_000)),
          ])
          releaseWaiter = null
        } else if (holdAnswer) {
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial ' } },
          })
          await Promise.race([
            new Promise((resolve) => { releaseWaiter = resolve }),
            new Promise((resolve) => setTimeout(resolve, 10_000)),
          ])
          releaseWaiter = null
        }
        const steps = [
          ['agent_message_chunk', 'Hello '],
          ['agent_message_chunk', 'from '],
          ['agent_message_chunk', 'the fake agent.'],
        ]
        for (const [kind, text] of steps) {
          if (cancelled) return
          if (slow) await new Promise((r) => setTimeout(r, 60))
          if (cancelled) return
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: kind, content: { type: 'text', text } },
          })
        }
      }
      void emit().then(() => {
        if (!cancelled && pendingPromptId === id) {
          pendingPromptId = null
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        }
      })
      break
    }
    default:
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
})
