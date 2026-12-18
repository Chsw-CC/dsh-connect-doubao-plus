/**
 * The dedicated Doubao work window should stay out of the user's way while the
 * bridge runs a turn — except when a human has to sign in, where it must be
 * visible. On Windows this is done through Win32 ShowWindow from a small
 * PowerShell helper; these tests pin WHICH window is targeted and the
 * minimize/restore commands, without spawning PowerShell.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const harness = vi.hoisted(() => ({ execFile: vi.fn() }))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, execFile: (...args: unknown[]) => harness.execFile(...args) }
})

import { minimizeDesktopWindow, restoreDesktopWindow } from '../src/doubao-desktop.ts'

type ExecCallback = (error: Error | null, stdout: string, stderr: string) => void

function stubExec(stdout: string, error: Error | null = null): void {
  harness.execFile.mockImplementation((_cmd: string, _args: string[], _opts: unknown, cb: ExecCallback) => {
    cb(error, stdout, '')
  })
}

function lastScript(): string {
  const call = harness.execFile.mock.calls.at(-1) as [string, string[], unknown, ExecCallback]
  const args = call[1]
  const index = args.indexOf('-EncodedCommand')
  expect(index).toBeGreaterThanOrEqual(0)
  return Buffer.from(args[index + 1] ?? '', 'base64').toString('utf16le')
}

describe('desktop window minimisation', () => {
  let dir: string
  const originalHome = process.env.DSH_DOUBAO_DESKTOP_HOME
  const originalPlatform = process.platform

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dsh-doubao-window-'))
    process.env.DSH_DOUBAO_DESKTOP_HOME = dir
    // The production guard is `process.platform === 'win32'`; tests run on all
    // three CI platforms, so pin the platform for this file.
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    harness.execFile.mockReset()
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    if (originalHome === undefined) delete process.env.DSH_DOUBAO_DESKTOP_HOME
    else process.env.DSH_DOUBAO_DESKTOP_HOME = originalHome
    rmSync(dir, { recursive: true, force: true })
  })

  it('targets the bridge instance by its own CDP port and minimizes it', async () => {
    writeFileSync(join(dir, 'port'), '58559\n')
    stubExec('ok\n')
    expect(await minimizeDesktopWindow()).toBe(true)
    expect(harness.execFile).toHaveBeenCalledTimes(1)
    const call = harness.execFile.mock.calls[0] as [string, string[], unknown, ExecCallback]
    expect(call[0]).toBe('powershell.exe')
    const script = lastScript()
    // Selecting by the unique bridge port is what keeps the user's own Doubao
    // window out of it.
    expect(script).toContain('--remote-debugging-port=58559')
    expect(script).toContain('--type=')
    expect(script).toContain('ShowWindow')
    expect(script).toContain("'minimize'")
    expect(script).toContain('IsIconic')
  })

  it('restores the window with SW_RESTORE when the user must sign in', async () => {
    writeFileSync(join(dir, 'port'), '58559\n')
    stubExec('ok\n')
    expect(await restoreDesktopWindow()).toBe(true)
    const script = lastScript()
    expect(script).toContain("'restore'")
    expect(script).toContain('ShowWindow')
  })

  it('reports false when no bridge window matched', async () => {
    writeFileSync(join(dir, 'port'), '58559\n')
    stubExec('miss\n')
    expect(await minimizeDesktopWindow()).toBe(false)
  })

  it('spawns nothing when there is no debug port yet', async () => {
    expect(await minimizeDesktopWindow()).toBe(false)
    expect(harness.execFile).not.toHaveBeenCalled()
  })

  it('degrades to false when PowerShell fails', async () => {
    writeFileSync(join(dir, 'port'), '58559\n')
    stubExec('', new Error('no powershell'))
    expect(await minimizeDesktopWindow()).toBe(false)
  })
})
