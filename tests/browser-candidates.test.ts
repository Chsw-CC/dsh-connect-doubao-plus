import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Linux browser coverage beyond /usr/bin.
 *
 * The upstream candidate list was four Windows paths, so a Linux host could
 * never sign in. This fork added a POSIX list, but it still missed the
 * packaging formats that do NOT install into /usr/bin: Flatpak exports live
 * under /var/lib/flatpak, Snap under /snap/bin, and AppImage / /opt layouts
 * put the binary nowhere findable without consulting PATH.
 *
 * Checked at source level because the lookup only runs on the host's own
 * platform: a behavioural test would have to fake process.platform AND a
 * filesystem, and would then assert on the fake rather than the real list.
 */
const source = readFileSync(join(import.meta.dirname, '..', 'src', 'doubao-auth-browser.ts'), 'utf8')

describe('POSIX browser candidates cover packaged installs', () => {
  it('looks inside Flatpak exports', () => {
    expect(source).toContain('/var/lib/flatpak/app/com.google.Chrome')
    expect(source).toContain('/var/lib/flatpak/app/org.chromium.Chromium')
  })

  it('looks inside Snap', () => {
    expect(source).toContain("/snap/bin/chromium")
    expect(source).toContain("/snap/bin/google-chrome")
  })

  it('covers the common distro binary names, not just one', () => {
    for (const name of ['google-chrome-stable', 'chromium-browser', 'microsoft-edge-stable', 'brave-browser']) {
      expect(source).toContain('/usr/bin/' + name)
    }
  })

  it('falls back to PATH for AppImage and /opt layouts', () => {
    expect(source).toContain('function whichBinary(')
    expect(source).toContain("spawnSync('which'")
  })

  it('does not throw when which is unavailable', () => {
    const body = source.slice(source.indexOf('function whichBinary('))
    expect(body).toContain('catch')
    expect(body).toContain('return undefined')
  })
})
