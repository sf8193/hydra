import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkUiScreenshots } from '../check-ui-screenshots.ts'

describe('checkUiScreenshots', () => {
  // Guards: non-UI files (including tests and non-shell .ts) requiring screenshots.
  test('skips when only non-UI files changed', () => {
    expect(
      checkUiScreenshots(['daemon.ts', 'web/__tests__/browser-turn.test.ts', 'web/__tests__/helper.tsx', 'web/live.ts'], ''),
    ).toEqual({ ok: true, skipped: true })
  })

  // Guards: UI edits (components, stylesheets/themes, HTML shell) slipping through with empty, commented, or relative images.
  test('fails UI changes without a hosted visible screenshot', () => {
    for (const file of ['web/settings.tsx', 'web/style/settings.css', 'web/style/themes/warm.css', 'web/build.ts']) {
      const empty = checkUiScreenshots([file], '')
      expect(empty.ok).toBe(false)
      if (!empty.ok) expect(empty.uiFiles).toEqual([file])
      expect(
        checkUiScreenshots([file], '<!--\n![shot](https://example.com/shot.png)\n<img src="https://example.com/shot.png">\n-->').ok,
      ).toBe(false)
      expect(checkUiScreenshots([file], '![local](./shots/home.png)').ok).toBe(false)
      expect(checkUiScreenshots([file], '<img src="./shots/home.png">').ok).toBe(false)
    }
  })

  // Guards: valid GitHub-hosted markdown and HTML screenshots being rejected.
  test('passes UI changes with a hosted markdown image or img tag', () => {
    expect(
      checkUiScreenshots(['web/settings.tsx'], '![Settings dark](https://raw.githubusercontent.com/org/repo/pr-assets/slug/settings.png)'),
    ).toEqual({ ok: true })
    expect(
      checkUiScreenshots(['web/style/settings.css'], '<img width="390" alt="Settings" src="https://github.com/user-attachments/assets/abc">'),
    ).toEqual({ ok: true })
  })

  // Guards: an unedited PR template accidentally satisfying the screenshot check.
  test('unedited PR template fails the check', () => {
    const template = readFileSync(join(import.meta.dir, '../../.github/PULL_REQUEST_TEMPLATE.md'), 'utf8')
    expect(checkUiScreenshots(['web/settings.tsx'], template).ok).toBe(false)
  })
})
