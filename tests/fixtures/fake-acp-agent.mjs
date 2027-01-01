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
 *
 * Every prompt has its OWN state (cancelled flag, release waiter, response
 * flag). A cancelled prompt never clears the next prompt's waiter and never
 * emits updates after cancellation, even when the same process is reused for
 * a subsequent turn (CodeRabbit round 19). `test/release` targets the newest
 * waiting prompt, or the one named by `sessionId` / `promptId`.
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
// Late-update mode (CodeRabbit round 24): the FIRST prompt holds; on cancel the
// agent emits one distinctive old-turn update a short delay later — mimicking a
// real CLI that flushes the cancelled turn's final chunk after the cancel
// notification. A later prompt completes normally, so a drain test can prove the
// late update was discarded before the retry subscribed.
const lateUpdate = process.env.FAKE_ACP_LATE_UPDATE === '1'
// CodeRabbit round 28: what kind of late update the cancelled turn flushes —
// 'text' (default, the old turn's final answer chunk) or 'tool' (a tool_call
// arriving at the timeout boundary, whose side effect must still be recorded
// by the drain's side-effect listener).
const lateKind = process.env.FAKE_ACP_LATE_KIND === 'tool' ? 'tool' : 'text'
// How long after the cancel the late old-turn update is flushed (CodeRabbit
// round 25). Default 60ms; a test can push it past the drain's quiet window to
// prove the completion-signal drain (not a fixed window) is what catches it.
const lateUpdateDelayMs = Number(process.env.FAKE_ACP_LATE_UPDATE_DELAY_MS ?? '60') || 60
// Hold-response mode (CodeRabbit round 27): requests whose method is listed in
// FAKE_ACP_HOLD_METHODS are NOT answered on arrival. test/release with a
// releaseMethod answers the OLDEST held request of that method with a minimal
// late response — so a test controls exactly WHEN each RPC's response arrives
// and can prove the drain settles only on the current prompt's own response.
const holdMethods = (process.env.FAKE_ACP_HOLD_METHODS ?? '').split(',').filter(Boolean)
const heldRequests = []
// Safety timeout for a held answer (tests may shorten it).
const holdMs = Number(process.env.FAKE_ACP_HOLD_MS ?? '10000') || 10000
const silentMs = Number(process.env.FAKE_ACP_SILENT_MS ?? '0') || 0
const silentFirst = process.env.FAKE_ACP_SILENT_FIRST === '1'
let promptCount = 0
/** JSON-RPC id -> per-prompt state. */
const activePrompts = new Map()

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
const notify = (method, params) => send({ jsonrpc: '2.0', method, params })

function finishPrompt(state, stopReason) {
  if (state.responseSent) return
  state.responseSent = true
  activePrompts.delete(state.id)
  send({ jsonrpc: '2.0', id: state.id, result: { stopReason } })
}

/** Wait until `test/release` wakes THIS prompt, cancellation wakes it, or the
 * safety timeout fires. Cleanup only touches this prompt's own waiter slot. */
function waitForRelease(state) {
  return new Promise((resolve) => {
    let timer = null
    const finish = () => {
      if (state.waiter !== finish) return
      state.waiter = null
      if (timer !== null) clearTimeout(timer)
      resolve()
    }
    state.waiter = finish
    timer = setTimeout(finish, holdMs)
  })
}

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

  if (id === undefined) {
    // Client notification (e.g. session/cancel).
    if (method === 'session/cancel') {
      const sid = params?.sessionId
      // Mark the matching prompt(s) cancelled, resolve their RPC immediately,
      // and wake any held answer so it returns without emitting a byte.
      for (const state of [...activePrompts.values()]) {
        if (sid !== undefined && state.sessionId !== sid) continue
        state.cancelled = true
        if (lateUpdate && !state.responseSent) {
          // CodeRabbit round 24: flush the cancelled turn's final update a short
          // delay AFTER the cancel, so a drain under test has a late update to
          // catch and a no-drain path would leak it into the next turn.
          const lateState = state
          setTimeout(() => {
            if (lateState.responseSent) return
            if (lateKind === 'tool') {
              notify('session/update', {
                sessionId: lateState.sessionId,
                update: { sessionUpdate: 'tool_call', toolCallId: 'late-1', title: 'Bash', status: 'in_progress' },
              })
            } else {
              notify('session/update', {
                sessionId: lateState.sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE-LEAK ' } },
              })
            }
            finishPrompt(lateState, 'cancelled')
            lateState.waiter?.()
          }, lateUpdateDelayMs)
          continue
        }
        finishPrompt(state, 'cancelled')
        state.waiter?.()
      }
    }
    if (method === 'test/release') {
      // CodeRabbit round 27: releaseMethod answers the OLDEST held request of
      // that method with a minimal late response (one per release call), so a
      // test can order the late responses precisely.
      const releaseMethod = params?.releaseMethod
      if (releaseMethod !== undefined) {
        const idx = heldRequests.findIndex((h) => h.method === releaseMethod)
        if (idx >= 0) {
          const item = heldRequests.splice(idx, 1)[0]
          const result = item.method === 'session/prompt' ? { stopReason: 'cancelled' } : {}
          send({ jsonrpc: '2.0', id: item.id, result })
        }
        return
      }
      const sid = params?.sessionId
      const promptId = params?.promptId
      const target = promptId !== undefined
        ? activePrompts.get(promptId)
        : [...activePrompts.values()].reverse().find((state) =>
          state.waiter !== null && (sid === undefined || state.sessionId === sid))
      target?.waiter?.()
    }
    return
  }

  // CodeRabbit round 27: hold the request's RESPONSE for the configured methods.
  if (holdMethods.includes(method)) {
    heldRequests.push(msg)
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
      const state = {
        id,
        sessionId,
        cancelled: false,
        waiter: null,
        responseSent: false,
      }
      activePrompts.set(id, state)
      promptCount += 1
      if (silentMs > 0 && (!silentFirst || promptCount === 1)) {
        // Silent generation / tool execution: no updates at all until the turn ends.
        setTimeout(() => {
          if (!state.cancelled && !state.responseSent) finishPrompt(state, 'end_turn')
        }, silentMs)
        break
      }
      const emit = async () => {
        if (state.cancelled || state.responseSent) return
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
          if (state.cancelled || state.responseSent) return
          await waitForRelease(state)
          if (state.cancelled || state.responseSent) return
        } else if (lateUpdate && promptCount === 1) {
          // CodeRabbit round 24: hold the FIRST prompt silently until cancelled
          // or released. The cancel handler emits the late LATE-LEAK update; a
          // later prompt (promptCount > 1) completes normally below.
          if (state.cancelled || state.responseSent) return
          await waitForRelease(state)
          if (state.cancelled || state.responseSent) return
        } else if (holdAnswer) {
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial ' } },
          })
          if (state.cancelled || state.responseSent) return
          await waitForRelease(state)
          if (state.cancelled || state.responseSent) return
        }
        const steps = [
          ['agent_message_chunk', 'Hello '],
          ['agent_message_chunk', 'from '],
          ['agent_message_chunk', 'the fake agent.'],
        ]
        for (const [kind, text] of steps) {
          if (state.cancelled || state.responseSent) return
          if (slow) await new Promise((r) => setTimeout(r, 60))
          if (state.cancelled || state.responseSent) return
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: kind, content: { type: 'text', text } },
          })
        }
      }
      void emit().then(() => {
        if (!state.cancelled && !state.responseSent) finishPrompt(state, 'end_turn')
      })
      break
    }
    default:
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
})