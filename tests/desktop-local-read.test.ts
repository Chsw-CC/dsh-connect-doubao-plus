/**
 * What the desktop bridge does when Doubao starts working instead of answering.
 *
 * Two cases look similar in the UI and must be treated differently:
 *
 *   * it switched the cloud computer to THIS computer to read the files the user
 *     named — that is the requested work, so the turn must continue;
 *   * it started operating the cloud desktop on its own — the user asked for an
 *     answer, not for the VM to be driven, so the turn stops.
 *
 * The rule is a pure function precisely so it can be pinned without a live CDP
 * page; the poll loop that consumes it needs a browser.
 */
import { describe, expect, it } from 'vitest'
import { desktopReadAbortReason } from '../src/doubao-desktop.ts'

const base = { acts: [] as string[], runtime: 'cloud', images: [] as string[] }

describe('desktop poll verdict', () => {
  it('keeps going after a switch to the local computer', () => {
    // The real transcript: "已切换到本机。现在我检查三份源文件…". The earlier
    // version aborted here and reported that Doubao "started working on its own",
    // which killed exactly the turn the user asked for.
    expect(desktopReadAbortReason({ ...base, runtime: 'local', acts: ['读写本地文件'] })).toBeUndefined()
    expect(desktopReadAbortReason({ ...base, runtime: 'local' })).toBeUndefined()
  })

  it('stops a task that drives the cloud desktop on its own', () => {
    const reason = desktopReadAbortReason({ ...base, acts: ['操作文件'] })
    expect(reason).toBeDefined()
    expect(reason).toContain('操作文件')
    // The message must not claim local-file reading is the problem any more.
    expect(reason).not.toContain('切到本地电脑')
  })

  it('treats a finished image turn as done, not as misbehaviour', () => {
    // The image tool registers as an act, so an image turn that produced its
    // pictures must not be aborted for having clicked something.
    expect(desktopReadAbortReason(
      { ...base, acts: ['生成文件'], images: ['https://example.test/a.png'] },
      { images: true },
    )).toBeUndefined()
  })

  it('still stops an image turn that acted without producing pictures', () => {
    expect(desktopReadAbortReason(
      { ...base, acts: ['生成文件'], images: [] },
      { images: true },
    )).toBeDefined()
  })

  it('says nothing about a plain text reply', () => {
    expect(desktopReadAbortReason(base)).toBeUndefined()
  })
})

describe('task tidying', () => {
  it('never hides a running task', async () => {
    // The selector rule lives in the injected script, so pin the behaviour that
    // matters: a task still being processed is skipped. `TIDY` is exported for
    // this assertion only — running it needs a browser.
    const { DESKTOP_TIDY_SCRIPT } = await import('../src/doubao-desktop.ts')
    // A running row must be recognised by these markers, or tidying would hide
    // work in progress and the next turn would open yet another task.
    expect(DESKTOP_TIDY_SCRIPT).toContain('处理中')
    expect(DESKTOP_TIDY_SCRIPT).toContain('进行中')
    // It must never delete: collapsing/archiving keeps the transcript readable.
    expect(DESKTOP_TIDY_SCRIPT).not.toContain('删除')
  })
})
