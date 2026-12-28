import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkUiScreenshots, hasEmbeddedScreenshot, isUiFile } from '../check-ui-screenshots.ts'

describe('checkUiScreenshots', () => {
  test('skips when only non-UI files changed', () => {
    const res = checkUiScreenshots(
      ['daemon.ts', 'web/__tests__/browser-turn.test.ts', 'web/__tests__/helper.tsx', 'web/live.ts'],
      '',
    )
    expect(res).toEqual({ ok: true, skipped: true })
  })

  test('fails UI changes with empty body or only HTML-commented images', () => {
    for (const file of ['web/settings.tsx', 'web/style/settings.css', 'web/style/themes/warm.css', 'web/index.html']) {
      expect(isUiFile(file)).toBe(true)
      const empty = checkUiScreenshots([file], '')
      expect(empty.ok).toBe(false)
      if (!empty.ok) {
        expect(empty.uiFiles).toEqual([file])
        expect(empty.message).toContain('bun scripts/capture-ui.ts /tmp/shots <routes>')
      }
      const commented = checkUiScreenshots(
        [file],
        '<!--\n![shot](https://example.com/shot.png)\n<img src="https://example.com/shot.png">\n-->',
      )
      expect(commented.ok).toBe(false)
    }
  })

  test('passes UI changes with a real markdown image or img tag', () => {
    expect(
      checkUiScreenshots(
        ['web/settings.tsx'],
        '![Settings dark](https://raw.githubusercontent.com/org/repo/pr-assets/slug/settings.png)',
      ),
    ).toEqual({ ok: true })
    expect(
      checkUiScreenshots(
        ['web/style/settings.css'],
        '<img width="390" alt="Settings" src="https://github.com/user-attachments/assets/abc">',
      ),
    ).toEqual({ ok: true })
    expect(hasEmbeddedScreenshot('![local](./shots/home.png)')).toBe(true)
    expect(hasEmbeddedScreenshot('<img src="">')).toBe(false)
  })

  test('unedited PR template does not satisfy the screenshot check', () => {
    const template = readFileSync(join(import.meta.dir, '../../.github/PULL_REQUEST_TEMPLATE.md'), 'utf8')
    expect(hasEmbeddedScreenshot(template)).toBe(false)
  })
})
