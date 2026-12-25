import { DOUBAO_IMAGE_MODEL_ID } from './doubao-catalog.ts'
import { toolResultAsText } from './doubao-tools.ts'
import type { TokenizableToolCall } from './doubao-tokens.ts'

export const DOUBAO_BODY_SAFETY_BYTES = 8_192
export const DOUBAO_PROMPT_BUDGET_BYTES = 220_000
const TURN_SEPARATOR = '\n\n'

/** Text blocks enter the prompt. Image blocks are uploaded separately. */
export function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (block && typeof block === 'object') {
      const record = block as { type?: string; text?: unknown; content?: unknown }
      if (typeof record.text === 'string') parts.push(record.text)
      else if (typeof record.content === 'string') parts.push(record.content)
    }
  }
  return parts.join('\n')
}

/**
 * Whether this turn targets the image alias.
 *
 * DSH may spell the model id with a provider prefix (`doubao/image-gen`) or in
 * another case; a missed match silently falls back to the full agent prompt,
 * which is how framework text ended up drawn into the picture.
 */
export function isImageModel(model: string | undefined): boolean {
  if (typeof model !== 'string' || model === '') return false
  const tail = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model
  return tail.trim().toLowerCase() === DOUBAO_IMAGE_MODEL_ID
}

/**
 * IMAGEGEN_PROMPT: pick the sentence the user actually typed.
 *
 * The transcript DSH hands us is not just that sentence: it carries the
 * developer prompt, a runtime snapshot, the skill catalog, the MCP listing and
 * memory pages, each as its own `user` message. Taking the last user message
 * therefore picked up a `<system-reminder>` block, and Doubao drew that text
 * into the picture — the reported "turn 1 step 1 / tup / tun" artefacts.
 *
 * A picture description is short and plain, so a message qualifies only when it
 * is bounded in length and carries no known marker or XML-ish wrapper.
 */
const FRAMEWORK_MARKERS = [
  'Current runtime context',
  'Current working directory:',
  'Time sampled while preparing',
  'Elapsed since the preceding',
  'Available skills:',
  '[Plugin context from',
  '[the previous turn was interrupted',
  '<system-reminder>',
  '<available_skills>',
  '<mcp_catalog>',
  '<hindsight_pages>',
  '<hindsight_page_refresh>',
  '<hindsight_knowledge',
  'A skill is a reusable set of task-specific instructions',
  'The following MCP servers are available',
  'You are an AI agent powered by',
]

/** Anything longer than this is machine context, not a picture request. */
const MAX_IMAGE_PROMPT_CHARS = 2000

function stripInjectedBlocks(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<hindsight_page_refresh>[\s\S]*?<\/hindsight_page_refresh>/g, '')
    .trim()
}

function looksLikeFramework(text: string): boolean {
  const head = text.slice(0, 400)
  if (head.startsWith('<')) return true
  if (/^[<\[]/.test(head) && head.includes('>')) return true
  return FRAMEWORK_MARKERS.some((marker) => head.includes(marker))
}

export function buildImagePrompt(
  all: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
  outgoing: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
): string {
  const source = all.length > 0 ? all : outgoing
  let fallback = ''
  for (let i = source.length - 1; i >= 0; i -= 1) {
    const message = source[i]
    if (message === null || typeof message !== 'object') continue
    if ((message.role ?? 'user') !== 'user') continue
    const text = stripInjectedBlocks(flattenContent(message.content))
    if (text === '' || looksLikeFramework(text)) continue
    if (text.length <= MAX_IMAGE_PROMPT_CHARS) return text
    if (fallback === '') fallback = text.slice(0, MAX_IMAGE_PROMPT_CHARS)
  }
  return fallback
}

type PromptMessage = {
  role?: string
  content?: unknown
  name?: string
  tool_calls?: TokenizableToolCall[]
}

/** Render the same turn for fitting and for full transcript assembly. */
function renderTurn(message: PromptMessage): string | undefined {
  const text = flattenContent(message.content)
  const role = message.role ?? 'user'
  if (role === 'tool') {
    return text ? toolResultAsText(message.name, text) : undefined
  }
  // Replay an assistant turn that carried tool calls back into the prompt as
  // the same ```doubao-tool fence the model is asked to emit, so a continued
  // conversation keeps the call/result pairing the emulation depends on. An
  // assistant message can have empty content but non-empty tool_calls, so this
  // branch must run BEFORE the empty-text skip below.
  if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    const fencedCalls = message.tool_calls
      .map((tc) => {
        const fnName = tc.function?.name ?? ''
        const rawArgs = tc.function?.arguments
        // arguments is typed `unknown` (OpenAI wire = JSON string, but a caller
        // may hand us an already-parsed object). Only parse when it is a string.
        let parsedArgs: unknown = rawArgs ?? {}
        if (typeof rawArgs === 'string') {
          try {
            parsedArgs = JSON.parse(rawArgs)
          } catch {
            /* keep the raw string when it is not valid JSON */
          }
        }
        return `\`\`\`doubao-tool\n${JSON.stringify({ name: fnName, arguments: parsedArgs })}\n\`\`\``
      })
      .join('\n\n')
    const trimmed = text.trim()
    const combined = trimmed ? `${trimmed}\n\n${fencedCalls}` : fencedCalls
    return `[assistant] ${combined}`
  }
  if (!text) return undefined
  return role === 'user' ? text : `[${role}] ${text}`
}

/** Flatten a transcript into one upstream message, keeping roles and tool results. */
export function buildPrompt(messages: readonly PromptMessage[] | undefined): string {
  if (!Array.isArray(messages) || messages.length === 0) return ''
  const turns: string[] = []
  for (const message of messages) {
    const turn = renderTurn(message)
    if (turn !== undefined) turns.push(turn)
  }
  return turns.join(TURN_SEPARATOR)
}

export interface PromptFit<T> {
  messages: T[]
  dropped: number
  truncated: boolean
  prompt?: string
}

/** Return the longest suffix that fits without splitting a surrogate pair. */
function utf8Tail(text: string, byteLimit: number): string {
  let start = text.length
  let remaining = byteLimit
  while (start > 0 && remaining > 0) {
    const last = text.charCodeAt(start - 1)
    const previous = text.charCodeAt(start - 2)
    const pair = last >= 0xdc00 && last <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
    const bytes = pair ? 4 : last < 0x80 ? 1 : last < 0x800 ? 2 : 3
    if (bytes > remaining) break
    remaining -= bytes
    start -= pair ? 2 : 1
  }
  return text.slice(start)
}

function clipTurn<T extends PromptMessage>(message: T, budget: number): { message: T; prompt: string } | undefined {
  // A one-byte marker measures the exact role prefix and any tool metadata.
  const overhead = Buffer.byteLength(renderTurn({ ...message, content: 'x' }) ?? 'x') - 1
  const content = utf8Tail(flattenContent(message.content), budget - overhead)
  const clipped = { ...message, content }
  const prompt = renderTurn(clipped) ?? ''
  if (prompt === '' || Buffer.byteLength(prompt) > budget) return undefined
  return { message: clipped, prompt }
}

/**
 * Bytes the tool contract may claim before it starts eating the transcript.
 *
 * DSH declares dozens of tools and the contract embeds every one's full JSON
 * schema, which alone can exceed the request budget. When that happens the
 * fitter's remaining budget goes <= 0 and EVERY turn clips to nothing, so the
 * turn failed with "no usable message content" even though the user had just
 * typed a sentence. Capping the contract keeps the transcript reachable.
 */
export const DOUBAO_CONTRACT_BUDGET_BYTES = 24_000

/** Keep the longest suffix under the prompt budget, including the tool contract. */
export function fitPromptToByteBudget<T extends PromptMessage>(
  messages: readonly T[],
  contractText: string,
): PromptFit<T> {
  const contractBytes = Math.min(Buffer.byteLength(contractText), DOUBAO_CONTRACT_BUDGET_BYTES)
  const budget = DOUBAO_PROMPT_BUDGET_BYTES - DOUBAO_BODY_SAFETY_BYTES - contractBytes
  const turns: string[] = []
  let used = 0
  let keepFrom = 0
  let dropped = 0
  // Work backwards so old turns beyond the budget never need rendering.
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    const turn = renderTurn(message)
    if (turn === undefined) continue
    const bytes = Buffer.byteLength(turn) + (turns.length === 0 ? 0 : TURN_SEPARATOR.length)
    if (used + bytes > budget) {
      if (turns.length === 0) {
        const clipped = clipTurn(message, budget)
        if (clipped === undefined) {
          // Last resort: ship SOMETHING rather than an empty prompt, which the
          // shim would reject as "no usable message content" and the user would
          // see as a failed turn with no explanation.
          const raw = flattenContent(message.content)
          const hardClipped = utf8Tail(raw, Math.max(1_024, budget))
          if (hardClipped.trim() !== '') {
            return {
              messages: messages.slice(index),
              dropped: index,
              truncated: true,
              prompt: hardClipped,
            }
          }
          return { messages: [], dropped: messages.length, truncated: true, prompt: '' }
        }
        return {
              messages: [clipped.message, ...messages.slice(index + 1)],
              dropped: index,
              truncated: true,
              prompt: clipped.prompt,
            }
      }
      dropped = keepFrom
      break
    }
    keepFrom = index
    used += bytes
    turns.push(turn)
  }
  return {
    messages: messages.slice(dropped),
    dropped,
    truncated: false,
    prompt: turns.reverse().join(TURN_SEPARATOR),
  }
}
