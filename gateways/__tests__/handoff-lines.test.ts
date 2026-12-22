// A hand-off feed's case as each gateway draws it: a nested list, case → holder → steps, one step inline after ›, two or more numbered.
import { describe, expect, test } from 'bun:test'
import { handoffLines as discord } from '../discord-home.js'
import { handoffLines as slack } from '../slack-home.js'
import type { Handoff } from '../../shared/feed.js'

const CASE: Handoff = { key: 'INC-6001', url: 'https://x.test/inc', holders: [
  { holder: 'you', steps: [{ move: 'Start the two catch-up dry runs', url: 'https://x.test/dry' }, { move: 'Start the incoming sync dry run', url: 'https://x.test/sync' }] },
  { holder: { session: 'plume' }, steps: [{ move: 'Check the first new Sorbet error', url: 'https://x.test/pr' }] },
  { holder: { outside: 'Treasury Prime' }, steps: [{ move: 'Reply on resends' }] },
] }

describe.each([['Discord', discord], ['Slack', slack]] as const)('%s', (_, draw) => {
  test('the case under the session\'s emoji; You, sessions and outsiders each in bold under their mark; one step after ›, two or more numbered', () => {
    expect(draw(CASE, '🦚', 'circles')).toBe([
      '- 🦚 [INC-6001](<https://x.test/inc>)',
      '  - 🫵 **You**',
      '    - ❶ [Start the two catch-up dry runs](<https://x.test/dry>)',
      '    - ❷ [Start the incoming sync dry run](<https://x.test/sync>)',
      '  - 🤖 **plume** › [Check the first new Sorbet error](<https://x.test/pr>)',
      '  - 🌐 **Treasury Prime** › Reply on resends',
    ].join('\n'))
  })
  test('a step asked in a reply links to it, and its direct link follows, named for what it opens', () => {
    const asked: Handoff = { key: 'A-1', holders: [{ holder: 'you', steps: [{ move: 'Run the task', url: 'https://x.test/reply', direct: { url: 'https://x.test/task', label: 'x.test' } }] }] }
    expect(draw(asked, '🦚', 'circles')).toEndWith('  - 🫵 **You** › [Run the task](<https://x.test/reply>) · [x.test ↗](<https://x.test/task>)')
  })
  test('keycaps when the feed says so', () => {
    expect(draw(CASE, '🦚', 'keycaps')).toContain('    - 1️⃣ [Start the two catch-up dry runs]')
  })
  test('a closed case is one line; a key with no page is bold', () => {
    expect(draw({ key: 'INC-6001', url: 'https://x.test/inc', done: true }, '🦚', 'circles')).toBe('- 🦚 [INC-6001](<https://x.test/inc>) › ✅ done')
    expect(draw({ key: 'perm-pin', done: true }, '🦚', 'circles')).toBe('- 🦚 **perm-pin** › ✅ done')
  })
  test('the header names the case as the board\'s line does: the key linked to its page, the name after it in bold; a bare key in bold', () => {
    const head = (h: Partial<Handoff>) => draw({ key: 'tag-17979', done: true, ...h } as Handoff, '🦦', 'circles')
    expect(head({ name: 'Ledger script review' })).toBe('- 🦦 tag-17979 **Ledger script review** › ✅ done')
    expect(head({ url: 'https://x.test/t' })).toBe('- 🦦 [tag-17979](<https://x.test/t>) › ✅ done')
    expect(head({ name: 'Ledger script review', url: 'https://x.test/t' })).toBe('- 🦦 [tag-17979](<https://x.test/t>) **Ledger script review** › ✅ done')
    expect(head({})).toBe('- 🦦 **tag-17979** › ✅ done')
  })
  test('a case\'s name cannot open markup', () => {
    expect(draw({ key: 'A-1', name: '*x* [y](z)', done: true }, '🦚', 'circles')).not.toContain('[y](z)')
  })
  test('a session\'s words cannot open markup', () => {
    const out = draw({ key: 'A-1', holders: [{ holder: { outside: '*bank*' }, steps: [{ move: '[x](y) `z`' }] }] }, '🦚', 'circles')
    expect(out).not.toContain('***bank')
    expect(out).not.toContain('[x](y)')
    expect(out).not.toContain('`z`')
  })
})
