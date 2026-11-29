/**
 * 工具模拟回合的「边写边发」规则。
 *
 * 模拟（prompt-level tool contract）要求整轮收集完才能解析 ```doubao-tool 围栏，
 * 但「整轮收集」被误当成「整轮不发送」：用户对着空气等 11.5s（实测），这是插件
 * 交互体验最差的一环。围栏本身只能从固定开头出现，围栏之前的都是普通正文，
 * 到达即可下发。
 *
 * 本模块只负责两条纯函数规则，便于单测：
 *   * {@link releaseText}    —— 一个不断增长的缓冲区里，哪一段可以立刻发出；
 *   * {@link unsentRemainder} —— 收尾时把「已发」与「最终可见文本」对账，只补发差额。
 *
 * @module dsh-connect-doubao-plus/live-text
 */

/**
 * 必须扣住不发的尾部长度。
 *
 * 最长的围栏开头是 ``` + 至多 8 个空格 + `doubao-tool`（11 字符）= 22，
 * 留 24 保证任何开头在被识别之前都不会先被当成正文发出去。
 */
export const FENCE_HOLD_CHARS = 24

/** 围栏开头：```doubao-tool（契约要求的工具围栏）或 ```json（兼容回退解析）。 */
const FENCE_OPEN_RE = /```[ \t]{0,8}(?:doubao-tool|[jJ][sS][oO][nN])/

export interface ReleasedText {
  /** 可以立刻下发的部分。 */
  emit: string
  /** 继续扣住的部分：它仍可能是一个围栏的开头。 */
  rest: string
  /** 已经命中围栏开头；从此整轮缓冲，等解析结果。 */
  fenced: boolean
}

/**
 * 从缓冲区头部取出可以安全下发的文本。
 *
 * 命中围栏（或 json 围栏）就只发它之前的部分，其余全部扣住；没命中则保留
 * {@link FENCE_HOLD_CHARS} 个字符的尾部——它可能是某个开头的残缺前缀。
 */
export function releaseText(buffer: string): ReleasedText {
  const open = buffer.search(FENCE_OPEN_RE)
  if (open >= 0) {
    return { emit: buffer.slice(0, open), rest: buffer.slice(open), fenced: true }
  }
  const keep = Math.min(buffer.length, FENCE_HOLD_CHARS)
  return {
    emit: buffer.slice(0, buffer.length - keep),
    rest: buffer.slice(buffer.length - keep),
    fenced: false,
  }
}

/**
 * 收尾对账：最终可见文本里尚未下发的差额。
 *
 * `finalText` 是解析掉围栏之后、trim 过的可见正文，`streamed` 是已经发给客户端的
 * 文本。正常情况下前者是后者的超集，差额就是被扣住的尾部和围栏之后的正文。
 * 若首尾 trim 让前缀对不齐，就退一步比较去掉前导空白的版本；仍对不齐则不再补发
 * （已经发出去的内容无法撤回，宁可少发也不重复）。
 */
export function unsentRemainder(finalText: string, streamed: string): string {
  if (finalText === '') return ''
  if (streamed === '') return finalText
  if (finalText.startsWith(streamed)) return finalText.slice(streamed.length)
  const trimmedStream = streamed.replace(/^\s+/, '')
  const trimmedFinal = finalText.replace(/^\s+/, '')
  if (trimmedFinal !== '' && trimmedFinal.startsWith(trimmedStream)) {
    return trimmedFinal.slice(trimmedStream.length)
  }
  return ''
}

/**
 * 补发时是否需要先断开一行。
 *
 * 只有围栏真的被解析掉时才需要：围栏两侧的换行会随围栏一起消失，直接拼会把
 * 「前言」和「后记」粘成一句。没有围栏时差额只是被扣住的尾巴，是同一句话的
 * 续写，插入空行反而把正文拆成两段。
 */
export function remainderSeparator(remainder: string, streamed: string, fenced: boolean): string {
  if (!fenced) return ''
  if (remainder === '' || streamed === '') return ''
  if (/^\s/.test(remainder) || /\n$/.test(streamed)) return ''
  return '\n\n'
}
