/**
 * Unit tests for the ACP step formatter (doubao-acp-chat.ts).
 *
 * Reference: magpie-doubao-work-auth streams every upstream step to the
 * client. The formatter turns the CLI's `tool_call` / `tool_call_update` /
 * `plan` updates into concise reasoning-panel lines so a long agent run shows
 * progress instead of going silent — which is also what keeps the idle
 * watchdogs renewed.
 */
import { describe, expect, it } from 'vitest'

import { createAcpStepFormatter } from '../src/doubao-acp-chat.ts'

describe('createAcpStepFormatter', () => {
  it('emits one line per tool state change and remembers the call name', () => {
    const format = createAcpStepFormatter()
    expect(format({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Bash', status: 'in_progress' }))
      .toBe('🔧 工具执行中：Bash\n')
    // An update carrying only status still knows the name from the first update.
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }))
      .toBe('✅ 工具完成：Bash\n')
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed' }))
      .toBe('❌ 工具失败：Bash\n')
  })

  it('dedupes repeated updates in the same state', () => {
    const format = createAcpStepFormatter()
    expect(format({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Read', status: 'in_progress' }))
      .toBe('🔧 工具执行中：Read\n')
    // rawInput patches repeat in_progress: only the first is a step.
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress' })).toBeNull()
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress' })).toBeNull()
  })

  it('keeps the last known state when an update omits status', () => {
    const format = createAcpStepFormatter()
    expect(format({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Bash', status: 'in_progress' }))
      .toBe('🔧 工具执行中：Bash\n')
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }))
      .toBe('✅ 工具完成：Bash\n')
    // A rawOutput patch without status must NOT resurrect in_progress after
    // the call already finished (ACP updates carry only changed fields).
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', rawOutput: 'done' })).toBeNull()
    // CodeRabbit round 26: ACP v1 lets the FIRST tool_call omit `status`
    // (default pending), so a first call with no status shows a waiting step
    // rather than nothing.
    expect(format({ sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'Read' }))
      .toBe('⏳ 工具等待执行：Read\n')
    // A tool_call_update for a call with no known name still has nothing to show.
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'c9', rawOutput: 'x' })).toBeNull()
  })

  it('distinguishes pending from in_progress', () => {
    const format = createAcpStepFormatter()
    // ACP v1 `pending` means the call has not started executing yet.
    expect(format({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Bash', status: 'pending' }))
      .toBe('⏳ 工具等待执行：Bash\n')
    // The real start still shows up after pending, and repeated states dedupe.
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress' }))
      .toBe('🔧 工具执行中：Bash\n')
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress' })).toBeNull()
  })

  it('falls back to the tool kind when no title arrives', () => {
    const format = createAcpStepFormatter()
    expect(format({ sessionUpdate: 'tool_call', toolCallId: 'c2', kind: 'execute', status: 'in_progress' }))
      .toBe('🔧 工具执行中：execute\n')
  })

  it('ignores updates without any name and non-step kinds', () => {
    const format = createAcpStepFormatter()
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'unknown', status: 'completed' })).toBeNull()
    expect(format({ sessionUpdate: 'agent_message_chunk' })).toBeNull()
    expect(format({ sessionUpdate: 'available_commands_update' })).toBeNull()
    expect(format({})).toBeNull()
    expect(format(null as unknown as Record<string, unknown>)).toBeNull()
  })

  it('renders plan updates with at most eight entries plus a tail note', () => {
    const format = createAcpStepFormatter()
    const entries = [
      { content: '第一步', status: 'completed' },
      { content: '第二步', status: 'in_progress' },
    ]
    expect(format({ sessionUpdate: 'plan', entries }))
      .toBe('📋 计划更新（2 项）：\n- [x] 第一步\n- [ ] 第二步\n')
    const many = Array.from({ length: 10 }, (_, i) => ({ content: `项${i}`, status: 'pending' }))
    const rendered = format({ sessionUpdate: 'plan', entries: many })
    expect(rendered).toContain('📋 计划更新（10 项）')
    expect(rendered).toContain('…等共 10 项')
    // Exactly the first eight entries render as checkbox lines: the eighth
    // is present, the ninth and tenth are not. Removing `.slice(0, 8)` must
    // fail this test, not slip through the total-count hint alone.
    const checkboxLines = (rendered ?? '').split('\n').filter((line) => line.startsWith('- ['))
    expect(checkboxLines).toHaveLength(8)
    expect(rendered).toContain('项7')
    expect(rendered).not.toContain('项8')
    expect(rendered).not.toContain('项9')
    expect(format({ sessionUpdate: 'plan', entries: [] })).toBeNull()
  })

  it('keeps independent calls apart', () => {
    const format = createAcpStepFormatter()
    expect(format({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Bash', status: 'in_progress' }))
      .toBe('🔧 工具执行中：Bash\n')
    expect(format({ sessionUpdate: 'tool_call', toolCallId: 'b', title: 'Read', status: 'in_progress' }))
      .toBe('🔧 工具执行中：Read\n')
    expect(format({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed' }))
      .toBe('✅ 工具完成：Bash\n')
  })
})
