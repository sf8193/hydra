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

  // Guards: UI edits slipping through with empty, commented, unclosed-comment, code-quoted, escaped, relative, spliced, or malformed images.
  test('fails UI changes without a hosted visible screenshot', () => {
    for (const file of ['web/settings.tsx', 'web/style/settings.css', 'web/style/themes/warm.css', 'web/build.ts']) {
      const empty = checkUiScreenshots([file], '')
      expect([file, empty.ok]).toEqual([file, false])
      if (!empty.ok) expect(empty.uiFiles).toEqual([file])
    }
    const rejected = [
      '<!--\n![shot](https://example.com/shot.png)\n<img src="https://example.com/shot.png">\n-->',
      '<!--\n![unclosed](https://example.com/shot.png)',
      '```md\n![fenced](https://example.com/shot.png)\n```',
      '```md\n![fenced](https://example.com/shot.png)\n````',
      '~~~md\n![tilde](https://example.com/shot.png)\n~~~',
      '`![inline](https://example.com/shot.png)`',
      '!<!-- c -->[alt](https://example.com/a.png)',
      '!`code`[alt](https://example.com/a.png)',
      '<img src="https://example.com/<!-- c -->a.png">',
      '\\![escaped](https://example.com/shot.png)',
      '\\\\\\![triple-escaped](https://example.com/shot.png)',
      '![local](./shots/home.png)',
      '<img src="./shots/home.png">',
      '<img data-src="https://example.com/shot.png">',
      '<img data-note="use src=\'https://example.com/shot.png\'">',
      '<img data-note="x src=\'https://example.com/shot.png\'>',
      '<img src="https://example.com/shot.png" data-note="unclosed>',
      '\\``![hidden](https://example.com/shot.png)`',
      '<img src="https://example.com/shot.png"',
    ]
    for (const body of rejected) {
      expect([body, checkUiScreenshots(['web/settings.tsx'], body).ok]).toEqual([body, false])
    }
  })

  // Guards: valid hosted markdown and HTML screenshots being rejected due to titles, escapes, stray backticks, or comment/fence interactions.
  test('passes UI changes with a hosted markdown image or img tag', () => {
    const accepted = [
      '![Settings dark](https://raw.githubusercontent.com/org/repo/pr-assets/slug/settings.png)',
      '![Settings](https://example.com/a.png "dark")',
      '![Settings](https://example.com/a.png \'light\')',
      '![`Settings` view](https://example.com/a.png)',
      '\\\\![even-escaped](https://example.com/a.png)',
      '<img width="390" alt="Settings" src="https://github.com/user-attachments/assets/abc">',
      '<!--> ![real](https://example.com/r.png) <!-- -->',
      '<!---> ![real](https://example.com/r.png) <!-- -->',
      '```html\n<!-- ex\n```\n![real](https://example.com/r.png)\n<!-- done -->',
      '<!--\n```md\n-->\n![real](https://example.com/r.png)',
      '```not`afence\n![real](https://example.com/r.png)',
      '## Summary\nChanged `foo to bar\n\n## UI Screenshots\n![real](https://example.com/a.png)\n\n## Verification\nRan `bun test`',
      'Changed `foo\n```md\nx\n```\n![real](https://example.com/a.png)\nRan `bun test`',
      '<!--\n`\n-->\n![real](https://example.com/a.png)\n<!--\n`\n-->',
      '` ![real](https://example.com/a.png) ``',
      '\\`![real](https://example.com/a.png)\\`',
    ]
    for (const body of accepted) {
      expect([body, checkUiScreenshots(['web/settings.tsx'], body)]).toEqual([body, { ok: true }])
    }
  })

  // Guards: an unedited PR template (even with a stray backtick in Summary) accidentally satisfying the screenshot check.
  test('unedited PR template fails the check even with a stray backtick', () => {
    const template = readFileSync(join(import.meta.dir, '../../.github/PULL_REQUEST_TEMPLATE.md'), 'utf8')
    expect(checkUiScreenshots(['web/settings.tsx'], template).ok).toBe(false)
    expect(checkUiScreenshots(['web/settings.tsx'], template.replace('<!-- What changed and why. -->', 'Tweaked `foo')).ok).toBe(false)
  })
})
