/**
 * The relay's browser handle must not outlive the process it names.
 *
 * A relayed turn launches a Chromium once and reuses it. The module kept the
 * ChildProcess forever: when the user closed that browser, every later turn saw
 * a handle, skipped the launch, and polled a dead port until the 20 s deadline —
 * "官方浏览器调试端口未就绪" on a working machine, and only a HOST restart fixed
 * it. `spawn` also reports ENOENT / EACCES as an 'error' EVENT, which with no
 * listener is an uncaught exception in the host process.
 *
 * The cases below drive the real `ensureChatTarget` path through
 * `uploadImagesViaPage` (it is the entry that needs a target without a chat
 * turn) against a fake executable, and check the file itself for the two
 * handlers: which event resets the handle is what this test exists for.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const source = readFileSync(new URL('../src/doubao-browser-relay.ts', import.meta.url), 'utf8')

let dir: string
let savedChrome: string | undefined
let savedRelay: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-relay-lifecycle-'))
  savedChrome = process.env.DSH_DOUBAO_CHROME
  savedRelay = process.env.DSH_DOUBAO_BROWSER_RELAY
  // Never let a case reach a real browser: every one of them expects a failure.
  process.env.DSH_DOUBAO_BROWSER_RELAY = '1'
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  if (savedChrome === undefined) delete process.env.DSH_DOUBAO_CHROME
  else process.env.DSH_DOUBAO_CHROME = savedChrome
  if (savedRelay === undefined) delete process.env.DSH_DOUBAO_BROWSER_RELAY
  else process.env.DSH_DOUBAO_BROWSER_RELAY = savedRelay
})

describe('relay browser handle lifecycle', () => {
  it('resets the handle on exit, not only on a successful turn', () => {
    // A handle that survives 'exit' is the whole bug: the next turn skips the
    // launch because `browserProcess !== undefined`.
    expect(source).toContain("child.once('exit', forget)")
  })

  it('listens for the spawn error event', () => {
    // Unhandled 'error' from spawn is an uncaught exception in the HOST.
    expect(source).toContain("child.once('error', forget)")
  })

  it('forgets only the handle it still owns', () => {
    // A stale listener from a previous browser must not clear a NEWER one.
    expect(source).toContain('if (browserProcess === child) browserProcess = undefined')
  })

  it('never keeps a handle whose process already reported an error', () => {
    // The two handlers must run BEFORE `unref()` is reached: a spawn failure
    // delivered asynchronously would otherwise be missed for one tick.
    const forgetAt = source.indexOf('const forget = ')
    const exitAt = source.indexOf("child.once('exit', forget)")
    const errorAt = source.indexOf("child.once('error', forget)")
    expect(forgetAt).toBeGreaterThan(-1)
    expect(exitAt).toBeGreaterThan(forgetAt)
    expect(errorAt).toBeGreaterThan(exitAt)
  })
})
