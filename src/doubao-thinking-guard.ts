/**
 * Pathological-repetition guard for Doubao's 深度思考 stream.
 *
 * WHY. A reasoning model can enter a loop that never terminates: the same
 * sentence, the same "Let me write. / OK. / Final." cadence, repeated for the
 * whole output budget. On Doubao that is not merely ugly — the turn keeps the
 * quota window open and never produces an answer, and the user has no signal
 * beyond "thinking" that never ends.
 *
 * WHAT IS BORROWED. The detection rule is taken from the TRAE channel in
 * dsh-our-free-model (MIT, `vendor/channel-pack/src/sse.ts`): a tail window of
 * ~3000 characters, the ratio of DISTINCT characters to total characters in
 * that window, plus a floor on how much text has sustained the loop. The window
 * ratio is measured by characters, not by lines, because a list of very short
 * lines ("1.", "2.", "- a") is normal output whose line-count ratio looks
 * pathological, while a real loop repeats sentences and therefore repeats
 * characters. The sustained-volume floor is what keeps an early wobble that
 * recovers from being cut: TRAE's own measurements had a self-healing sample
 * whose ratio dipped for ~1 KB and then produced a tool call.
 *
 * WHAT IS DIFFERENT. This guard never cancels the upstream turn. Doubao can
 * still answer after the reasoning ends, and cutting the socket would discard
 * an answer that is already on its way; the caller only stops RELAYING the
 * reasoning deltas, which is the part the user cannot act on.
 *
 * @module dsh-connect-doubao-plus/thinking-guard
 */

/** Tail window the ratio is computed over. */
const DEFAULT_WINDOW_CHARS = 3000
/** Below this ratio the window is repetitive enough to count as looping. */
const DEFAULT_MAX_DISTINCT_CHAR_RATIO = 0.35
/** A loop needs at least this many non-empty lines in the window. */
const DEFAULT_MIN_LINES = 40
/**
 * Sustained repetitive volume before the verdict is delivered.
 *
 * A self-healing wobble must not be cut, and a short burst of repeated filler
 * ("Hmm.") is not a loop; 2000 characters is roughly a paragraph of genuine
 * repetition and far above the ~1 KB wobble observed in the reference data.
 */
const DEFAULT_MIN_LOOP_CHARS = 2000

export interface ThinkingLoopGuardOptions {
  windowChars?: number
  maxDistinctCharRatio?: number
  minLines?: number
  minLoopChars?: number
}

export interface ThinkingLoopDiagnostics {
  /** Characters observed so far. */
  observedChars: number
  /** Non-empty lines in the tail window. */
  lines: number
  distinctLines: number
  /** Character-weighted distinct ratio in the window (1 = all new). */
  distinctCharRatio: number
  /** Characters the loop has sustained without a break. */
  runChars: number
}

export interface ThinkingLoopGuard {
  /**
   * Feed one reasoning delta. Returns true exactly once — the first call that
   * confirms the loop — so a caller can report it without repeating itself.
   */
  observe(delta: string): boolean
  readonly detected: boolean
  readonly diagnostics: ThinkingLoopDiagnostics | undefined
}

/** Whether the guard runs; any explicit falsy value disables it. */
export function thinkingGuardEnabled(raw: string | undefined = process.env.DSH_DOUBAO_THINKING_GUARD): boolean {
  if (raw === undefined) return true
  const value = raw.trim().toLowerCase()
  return !(value === '0' || value === 'false' || value === 'no' || value === 'off')
}

export function createThinkingLoopGuard(options: ThinkingLoopGuardOptions = {}): ThinkingLoopGuard {
  const windowChars = options.windowChars ?? DEFAULT_WINDOW_CHARS
  const maxRatio = options.maxDistinctCharRatio ?? DEFAULT_MAX_DISTINCT_CHAR_RATIO
  const minLines = options.minLines ?? DEFAULT_MIN_LINES
  const minLoopChars = options.minLoopChars ?? DEFAULT_MIN_LOOP_CHARS

  let text = ''
  let detected = false
  let runChars = 0
  let hit: ThinkingLoopDiagnostics | undefined

  return {
    get detected(): boolean { return detected },
    get diagnostics(): ThinkingLoopDiagnostics | undefined { return hit },
    observe(delta: string): boolean {
      if (detected || delta === '') return false
      text += delta
      // Only the tail matters: a loop is a LOCAL, sustained phenomenon, and
      // scanning the whole reasoning would make the guard quadratic.
      const window = text.slice(Math.max(0, text.length - windowChars))
      const lines = window.split('\n').map((line) => line.trim()).filter((line) => line.length > 0)
      const totalChars = lines.reduce((sum, line) => sum + line.length, 0)
      const distinctChars = [...new Set(lines)].reduce((sum, line) => sum + line.length, 0)
      const ratio = totalChars === 0 ? 1 : distinctChars / totalChars

      if (!(lines.length >= minLines && ratio < maxRatio)) {
        // Any recovery resets the run, so a loop that resumes is judged on its
        // own continuous stretch instead of inheriting earlier credit.
        runChars = 0
        return false
      }
      runChars += delta.length
      if (runChars < minLoopChars) return false

      detected = true
      hit = {
        observedChars: text.length,
        lines: lines.length,
        distinctLines: new Set(lines).size,
        distinctCharRatio: ratio,
        runChars,
      }
      return true
    },
  }
}
