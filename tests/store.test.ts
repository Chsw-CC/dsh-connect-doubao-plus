/**
 * Tests for the plugin's own settings file.
 *
 * These matter more than the average unit test: this file is the ONLY place a
 * setting can be persisted (the host settings path is closed to this plugin —
 * see `src/doubao-store.ts`), so a regression here is the silent-revert bug
 * coming back.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectiveIds } from '../src/doubao-config.ts'
import {
  readStoredSettings,
  settingsFilePath,
  withStoredSettings,
  writeStoredImagegenSettings,
  writeStoredSetting,
} from '../src/doubao-store.ts'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-store-'))
  file = join(dir, 'settings.json')
  vi.stubEnv('DSH_DOUBAO_IMAGEGEN_PORT', undefined)
  vi.stubEnv('DSH_DOUBAO_IMAGEGEN_TOKEN', undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('readStoredSettings', () => {
  it('returns {} when the file does not exist', () => {
    expect(readStoredSettings(file)).toEqual({})
  })

  it('returns {} for corrupt JSON rather than throwing', () => {
    writeFileSync(file, '{not json', 'utf8')
    expect(readStoredSettings(file)).toEqual({})
  })

  it('keeps only recognised, correctly typed fields', () => {
    writeFileSync(file, JSON.stringify({
      enabledModelIds: ['0', 7, '3'],
      toolEmulation: 'yes',
      somethingElse: 'ignored',
    }), 'utf8')
    const stored = readStoredSettings(file)
    expect(stored.enabledModelIds).toEqual(['0', '3'])
    expect(stored.toolEmulation).toBeUndefined()
  })
})

describe('writeStoredSetting', () => {
  it('creates the file and the parent directory on first write', () => {
    const nested = join(dir, 'a', 'b', 'settings.json')
    writeStoredSetting('toolEmulation', true, nested)
    expect(readStoredSettings(nested)).toEqual({ toolEmulation: true })
  })

  it('merges into existing fields instead of replacing the object', () => {
    writeStoredSetting('enabledModelIds', ['0'], file)
    writeStoredSetting('toolEmulation', true, file)
    expect(readStoredSettings(file)).toEqual({ enabledModelIds: ['0'], toolEmulation: true })
  })

  it('overwrites the same field', () => {
    writeStoredSetting('toolEmulation', true, file)
    writeStoredSetting('toolEmulation', false, file)
    expect(readStoredSettings(file)).toEqual({ toolEmulation: false })
  })

  it('leaves no temp file behind', () => {
    writeStoredSetting('toolEmulation', true, file)
    expect(readdirSync(dir).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('rejects an unknown field', () => {
    expect(() => { writeStoredSetting('nope', true, file) }).toThrow('not persistable')
  })

  it('rejects a wrong value type without touching the file', () => {
    writeStoredSetting('toolEmulation', true, file)
    expect(() => { writeStoredSetting('toolEmulation', 'true', file) }).toThrow('invalid value')
    expect(readStoredSettings(file)).toEqual({ toolEmulation: true })
  })

  it('rejects a non-string element in the model list', () => {
    expect(() => { writeStoredSetting('enabledModelIds', ['0', 3], file) }).toThrow('invalid value')
  })

  it('writes valid JSON that a fresh read can parse', () => {
    writeStoredSetting('enabledModelIds', ['0', '3'], file)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ enabledModelIds: ['0', '3'] })
  })
})

describe('withStoredSettings', () => {
  it('falls back to the Loader config when no file exists', () => {
    const merged = withStoredSettings({ enabledModelIds: ['0'], toolEmulation: true }, file)
    expect(merged).toEqual({
      enabledModelIds: ['0'],
      toolEmulation: true,
      profileDir: '',
      autoCheckin: false,
      projectId: '',
      projectName: '',
      // The images endpoint stays CLOSED on an upgrade: port 0 is ephemeral
      // (the plugin's chat-only behaviour) and an empty token means the route
      // does not exist until the user configures one.
      imagegenPort: 0,
      imagegenToken: '',
    })
  })

  it('lets the file win over the Loader config', () => {
    // The file is the only place a write can land, so a disagreeing Loader
    // config is stale by definition — trusting it would resurrect the bug.
    writeStoredSetting('toolEmulation', false, file)
    const merged = withStoredSettings({ enabledModelIds: ['0'], toolEmulation: true }, file)
    expect(merged.toolEmulation).toBe(false)
    expect(merged.enabledModelIds).toEqual(['0'])
  })

  it('stores and returns the manual profile directory', () => {
    writeStoredSetting('profileDir', 'D:/Doubao/User Data', file)
    expect(readStoredSettings(file)).toEqual({ profileDir: 'D:/Doubao/User Data' })
  })

  it('lets a stored profile directory win over the Loader config', () => {
    // A recorded pick is the one value we know reached disk, so a disagreeing
    // Loader entry is stale by definition.
    writeStoredSetting('profileDir', 'D:/Doubao/User Data', file)
    const merged = withStoredSettings({ profileDir: 'C:/stale' }, file)
    expect(merged.profileDir).toBe('D:/Doubao/User Data')
  })

  it('falls back to the Loader profile directory before the empty default', () => {
    const merged = withStoredSettings({ profileDir: 'E:/Doubao/User Data' }, file)
    expect(merged.profileDir).toBe('E:/Doubao/User Data')
  })

  it('treats a blank profile directory as unset so auto-detection resumes', () => {
    writeStoredSetting('profileDir', '', file)
    const merged = withStoredSettings({ profileDir: 'E:/Doubao/User Data' }, file)
    expect(merged.profileDir).toBe('')
  })

  it('rejects a non-string profile directory', () => {
    expect(() => { writeStoredSetting('profileDir', 42, file) }).toThrow('invalid value')
  })

  it('defaults to "never configured", tools on and automatic discovery', () => {
    // `undefined` — not `[]` — so a first-run install serves the whole catalog.
    // The Host's `[]` placeholder must not survive the merge as a selection.
    expect(withStoredSettings(undefined, file)).toEqual({
      enabledModelIds: undefined,
      toolEmulation: true,
      profileDir: '',
      autoCheckin: false,
      projectId: '',
      projectName: '',
      // Defaults that add a capability must be CLOSED by default: upgrading the
      // plugin must not open a listener that spends the user's quota.
      imagegenPort: 0,
      imagegenToken: '',
    })
    expect(withStoredSettings({ enabledModelIds: [] }, file).enabledModelIds).toBeUndefined()
  })

  it('round-trips the image endpoint settings', () => {
    // Both fields are persisted through the same whitelist as everything else:
    // a field the normaliser drops would save "successfully" and never land.
    writeStoredSetting('imagegenToken', 'my-imagegen-token', file)
    writeStoredSetting('imagegenPort', 37907, file)
    expect(readStoredSettings(file)).toMatchObject({
      imagegenToken: 'my-imagegen-token',
      imagegenPort: 37907,
    })
    const merged = withStoredSettings({}, file)
    expect(merged.imagegenToken).toBe('my-imagegen-token')
    expect(merged.imagegenPort).toBe(37907)
  })

  it('honors image presets until the card explicitly overrides them', () => {
    vi.stubEnv('DSH_DOUBAO_IMAGEGEN_PORT', '37907')
    vi.stubEnv('DSH_DOUBAO_IMAGEGEN_TOKEN', 'environment-image-key')
    try {
      const config = { imagegenPort: 0, imagegenToken: '' }
      expect(withStoredSettings(config, file)).toMatchObject({ imagegenPort: 37907, imagegenToken: 'environment-image-key' })
      expect(withStoredSettings({ imagegenPort: 37909, imagegenToken: 'host-image-key' }, file))
        .toMatchObject({ imagegenPort: 37909, imagegenToken: 'host-image-key' })
      writeStoredImagegenSettings({ port: 0, token: '' }, file)
      expect(withStoredSettings(config, file)).toMatchObject({ imagegenPort: 0, imagegenToken: '' })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('keeps a stored empty list as a deliberate "ticked none"', () => {
    // The user pressed "select none" and saved. Folding that back into
    // `undefined` would silently re-publish every entry, which is the very
    // class of bug this change fixes — so the FILE wins, verbatim.
    writeStoredSetting('enabledModelIds', [], file)
    const merged = withStoredSettings({ enabledModelIds: ['0'] }, file)
    expect(merged.enabledModelIds).toEqual([])
  })

  it('keeps a stored list even when the Loader default is empty', () => {
    writeStoredSetting('enabledModelIds', ['person-glm-5-4'], file)
    const merged = withStoredSettings({ enabledModelIds: [] }, file)
    expect(merged.enabledModelIds).toEqual(['person-glm-5-4'])
  })

  it('survives a settings-change reload driven by the Loader copy', () => {
    // Regression for the picker/settings mismatch: the host fires
    // `loader/volatile-update` carrying the LOADER's copy of this namespace,
    // which on this host line is always the empty default. Rebuilding from that
    // payload yielded `enabledModelIds: []` -> effectiveIds() -> undefined ->
    // "serve the whole catalog", so the model picker listed models the card had
    // unticked. The reload must go through the file, exactly as
    // `src/index.ts onSettingsChanged` now does.
    writeStoredSetting('enabledModelIds', ['5', 'image-gen'], file)
    const loaderCopy = { enabledModelIds: [], toolEmulation: false, profileDir: '' }
    const reloaded = withStoredSettings(loaderCopy, file)
    expect(reloaded.enabledModelIds).toEqual(['5', 'image-gen'])
    expect(effectiveIds(reloaded)).toEqual(['5', 'image-gen'])
    // ...while the payload that used to be trusted would have widened the picker:
    // it is the schema's `[]` placeholder, which `withStoredSettings` folds to
    // `undefined`; read raw it means "ticked none", i.e. the opposite failure.
    expect(effectiveIds(loaderCopy)).toEqual([])
  })
})

describe('settingsFilePath', () => {
  it('lives next to the credential cache under ~/.dsh', () => {
    expect(settingsFilePath()).toMatch(/[\\/]\.dsh[\\/]dsh-connect-doubao\.settings\.json$/)
  })
})
