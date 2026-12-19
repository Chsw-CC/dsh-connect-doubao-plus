/**
 * Desktop bridge behaviour around a turn:
 *
 *   * the agent working (reading files, running code, operating the cloud
 *     computer) IS the requested work, so the poll loop must keep waiting for
 *     the finished reply instead of aborting it;
 *   * a finished conversation is filed into the `dsh-connect-doubao-plus`
 *     project through the client's real sidebar menu so 最近 stays readable.
 *
 * The sidebar is built from Radix dropdowns. The tidy script drives them with
 * synthetic PointerEvents *inside the page*, which cannot be run without a
 * browser — what the tests pin is the script's content (real selectors, the
 * named project, no 归档/删除) and the result mapping.
 */
import { describe, expect, it } from 'vitest'
import {
  DESKTOP_TIDY_PROJECT,
  desktopPollAction,
  moveConversationToProject,
  type DesktopTidyPage,
} from '../src/doubao-desktop.ts'

describe('desktop poll action', () => {
  const base = { acts: [] as string[], images: [] as string[] }

  it('keeps polling when Doubao operates the cloud computer or files', () => {
    // The real failure: "豆包的智能体没有只回复文字，而是开始在云电脑上自己动手（操作文件）。任务已停止…"
    expect(desktopPollAction({ ...base, acts: ['操作文件'] })).toBe('continue')
    expect(desktopPollAction({ ...base, acts: ['运行代码', '操作文件'] })).toBe('continue')
    expect(desktopPollAction(base)).toBe('continue')
  })

  it('keeps polling for every runtime, including local-computer work', () => {
    // The snapshot type has no runtime field — the poll action must not depend
    // on where the work happens, only on whether the turn is still running.
    const withRuntime = { acts: ['读写本地文件'], images: [] as string[], runtime: 'local' }
    expect(desktopPollAction(withRuntime)).toBe('continue')
  })

  it('finishes an image turn once it has produced pictures', () => {
    expect(desktopPollAction(
      { acts: ['生成文件'], images: ['https://example.test/a.png'] },
      { images: true },
    )).toBe('image-done')
  })

  it('keeps waiting for an image turn that has not produced any picture', () => {
    expect(desktopPollAction({ acts: ['生成文件'], images: [] }, { images: true })).toBe('continue')
  })
})

function fakePage(result: string | string[] | (() => never) = 'moved') {
  const evals: string[] = []
  const sequence = Array.isArray(result) ? result : null
  const page: DesktopTidyPage = {
    async eval(expression: string) {
      evals.push(expression)
      if (typeof result === 'function') result()
      if (sequence !== null) return sequence[Math.min(evals.length - 1, sequence.length - 1)]
      return result
    },
  }
  return { page, evals }
}

describe('desktop task tidying into the project', () => {
  it('targets the project the user asked for', () => {
    expect(DESKTOP_TIDY_PROJECT).toBe('dsh-connect-doubao-plus')
  })

  it('uses the real sidebar selectors and only the named project entry', async () => {
    const fake = fakePage('moved')
    const ok = await moveConversationToProject(fake.page, '38461037612397314')
    expect(ok).toBe(true)
    expect(fake.evals).toHaveLength(1)
    const script = fake.evals[0] ?? ''
    // Real DOM measured on a live signed-in client.
    expect(script).toContain('conversation-section')
    expect(script).toContain('conversation-list-v2-item')
    expect(script).toContain('chat_list_item_more_button')
    expect(script).toContain('conversation-more-submenu-trigger')
    expect(script).toContain('conversation-list-v2-move-to-project-trigger')
    // The project is matched by its visible name, never by a positional index.
    expect(script).toContain(JSON.stringify(DESKTOP_TIDY_PROJECT))
    expect(script).toContain('[role=menuitem]')
    // Never touches the destructive entries.
    expect(script).not.toContain('归档')
    expect(script).not.toContain('删除')
    expect(script).not.toContain('conversation-list-v2-item-hide')
  })

  it('reports success only when the script confirms the row left 最近', async () => {
    for (const outcome of ['absent', 'no-more-button', 'no-submenu', 'no-move-to-project', 'no-project', 'still-listed']) {
      const fake = fakePage(outcome)
      expect(await moveConversationToProject(fake.page, '38461037612397314', { attempts: 2, intervalMs: 1 })).toBe(false)
    }
  })

  it('retries when the client drops the first selection', async () => {
    const fake = fakePage(['still-listed', 'moved'])
    expect(await moveConversationToProject(fake.page, '38461037612397314', { intervalMs: 1 })).toBe(true)
    expect(fake.evals).toHaveLength(2)
  })

  it('stops immediately when the row is already gone from 最近', async () => {
    const fake = fakePage('absent')
    expect(await moveConversationToProject(fake.page, '38461037612397314', { intervalMs: 1 })).toBe(false)
    expect(fake.evals).toHaveLength(1)
  })

  it('closes any open menu with Escape on failure paths', async () => {
    const fake = fakePage('moved')
    await moveConversationToProject(fake.page, '38461037612397314')
    const script = fake.evals[0] ?? ''
    expect(script).toContain("new KeyboardEvent('keydown'")
    expect(script).toContain('Escape')
  })

  it('treats an evaluation failure as "not tidied", never as a turn failure', async () => {
    const fake = fakePage(() => { throw new Error('page gone') })
    expect(await moveConversationToProject(fake.page, '38461037612397314', { attempts: 2, intervalMs: 1 })).toBe(false)
  })

  it('ignores ids that could break out of the selector', async () => {
    const fake = fakePage('moved')
    expect(await moveConversationToProject(fake.page, 'bad"id]')).toBe(false)
    expect(fake.evals).toEqual([])
  })
})
