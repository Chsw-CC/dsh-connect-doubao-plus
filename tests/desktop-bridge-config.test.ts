import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  desktopBridgeAppPath,
  desktopBridgeEnabled,
  desktopBridgeStatus,
  setDesktopBridgeEnabled,
} from '../src/doubao-desktop.ts'

let home = ''
let savedHome: string | undefined
let savedProfile: string | undefined
let savedApp: string | undefined
let savedBridge: string | undefined

beforeEach(() => {
  savedHome = process.env.HOME
  savedProfile = process.env.USERPROFILE
  savedApp = process.env.DSH_DOUBAO_DESKTOP_APP
  savedBridge = process.env.DSH_DOUBAO_DESKTOP_BRIDGE
  home = mkdtempSync(join(tmpdir(), 'doubao-desktop-config-'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  delete process.env.DSH_DOUBAO_DESKTOP_APP
  delete process.env.DSH_DOUBAO_DESKTOP_BRIDGE
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
  for (const [name, value] of [
    ['HOME', savedHome], ['USERPROFILE', savedProfile],
    ['DSH_DOUBAO_DESKTOP_APP', savedApp], ['DSH_DOUBAO_DESKTOP_BRIDGE', savedBridge],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe('desktop bridge opt-in', () => {
  it('is off by default and follows the persisted switch without a restart', () => {
    expect(desktopBridgeEnabled()).toBe(false)
    const path = setDesktopBridgeEnabled(true)
    expect(path).toContain('doubao-desktop-bridge.json')
    expect(desktopBridgeEnabled()).toBe(true)
    setDesktopBridgeEnabled(false)
    expect(desktopBridgeEnabled()).toBe(false)
  })

  it('lets the explicit environment override the file', () => {
    setDesktopBridgeEnabled(true)
    process.env.DSH_DOUBAO_DESKTOP_BRIDGE = '0'
    expect(desktopBridgeEnabled()).toBe(false)
    process.env.DSH_DOUBAO_DESKTOP_BRIDGE = '1'
    expect(desktopBridgeEnabled()).toBe(true)
  })

  it('reports the configured app path and availability', () => {
    process.env.DSH_DOUBAO_DESKTOP_APP = process.execPath
    expect(desktopBridgeAppPath()).toBe(process.execPath)
    expect(desktopBridgeStatus()).toMatchObject({ enabled: false, available: true, appPath: process.execPath })
    process.env.DSH_DOUBAO_DESKTOP_APP = join(home, 'not-installed.exe')
    expect(desktopBridgeAvailableForTest()).toBe(false)
  })
})

function desktopBridgeAvailableForTest(): boolean {
  return desktopBridgeStatus().available
}
