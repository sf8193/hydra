// A hand-off feed's case as each gateway draws it: a nested list, case → holder → steps, one step inline after ›, two or more numbered.
import { describe, expect, test } from 'bun:test'
import { handoffLines as discord } from '../discord-home.js'
import { handoffLines as slack } from '../slack-home.js'
import type { Handoff, HandoffStyle } from '../../shared/feed.js'

const CIRCLES: HandoffStyle = { numbers: 'circles', size: 'normal' }

const CASE: Handoff = { key: 'INC-6001', url: 'https://x.test/inc', holders: [
  { holder: 'you', steps: [{ move: 'Start the two catch-up dry runs', url: 'https://x.test/dry' }, { move: 'Start the incoming sync dry run', url: 'https://x.test/sync' }] },
  { holder: { session: 'plume' }, steps: [{ move: 'Check the first new Sorbet error', url: 'https://x.test/pr' }] },
  { holder: { outside: 'Treasury Prime' }, steps: [{ move: 'Reply on resends' }] },
] }

describe.each([['Discord', discord], ['Slack', slack]] as const)('%s', (_, draw) => {
  test('the case under the session\'s emoji; You, sessions and outsiders each in bold under their mark; one step after ›, two or more numbered', () => {
    expect(draw(CASE, '🦚', CIRCLES)).toBe([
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
    expect(draw(asked, '🦚', CIRCLES)).toEndWith('  - 🫵 **You** › [Run the task](<https://x.test/reply>) · [x.test ↗](<https://x.test/task>)')
  })
  test('keycaps when the feed says so', () => {
    expect(draw(CASE, '🦚', { numbers: 'keycaps', size: 'normal' })).toContain('    - 1️⃣ [Start the two catch-up dry runs]')
  })
  test('a closed case is one line; a key with no page is bold', () => {
    expect(draw({ key: 'INC-6001', url: 'https://x.test/inc', done: true }, '🦚', CIRCLES)).toBe('- 🦚 [INC-6001](<https://x.test/inc>) › ✅ done')
    expect(draw({ key: 'perm-pin', done: true }, '🦚', CIRCLES)).toBe('- 🦚 **perm-pin** › ✅ done')
  })
  test('the header names the case as the board\'s line does: the key linked to its page, the name after it in bold; a bare key in bold', () => {
    const head = (h: Partial<Handoff>) => draw({ key: 'tag-17979', done: true, ...h } as Handoff, '🦦', CIRCLES)
    expect(head({ name: 'Ledger script review' })).toBe('- 🦦 tag-17979 **Ledger script review** › ✅ done')
    expect(head({ url: 'https://x.test/t' })).toBe('- 🦦 [tag-17979](<https://x.test/t>) › ✅ done')
    expect(head({ name: 'Ledger script review', url: 'https://x.test/t' })).toBe('- 🦦 [tag-17979](<https://x.test/t>) **Ledger script review** › ✅ done')
    expect(head({})).toBe('- 🦦 **tag-17979** › ✅ done')
  })
  test('a case\'s name cannot open markup', () => {
    expect(draw({ key: 'A-1', name: '*x* [y](z)', done: true }, '🦚', CIRCLES)).not.toContain('[y](z)')
  })
  test('a session\'s words cannot open markup', () => {
    const out = draw({ key: 'A-1', holders: [{ holder: { outside: '*bank*' }, steps: [{ move: '[x](y) `z`' }] }] }, '🦚', CIRCLES)
    expect(out).not.toContain('***bank')
    expect(out).not.toContain('[x](y)')
    expect(out).not.toContain('`z`')
  })
})

describe('size = "small": no list; each holder followed by › (anyone outside hydra tagged `External`), every step on its own numbered ◦ line, its direct link after ➢, indented with braille blanks (U+2800), which no platform trims', () => {
  const SMALL: HandoffStyle = { numbers: 'circles', size: 'small' }
  const NOCF: Handoff = { key: 'NOCF-142', url: 'https://x.test/case', holders: [
    { holder: 'you', steps: [{ move: 'Send the Slack draft asking Thomas to check the 12/7 debit', url: 'https://x.test/msg1', direct: { url: 'https://acme.slack.com/archives/C1/p2', label: 'Slack' } }] },
    { holder: { outside: 'Thomas' }, steps: [{ move: 'Confirm the 12/7 debit was not refunded', url: 'https://x.test/msg2' }, { move: 'Reply in the thread', url: 'https://x.test/msg3' }] },
  ] }

  test('Discord: every line is subtext; two holders, a lone step numbered, a direct link after its step', () => {
    expect(discord(NOCF, '🐺', SMALL)).toBe([
      '-# 🐺 [NOCF-142](<https://x.test/case>)',
      '-# ⠀⠀🫵 **You** ›',
      '-# ⠀⠀⠀⠀◦ ❶ [Send the Slack draft asking Thomas to check the 12/7 debit](<https://x.test/msg1>) ➢ 🔗 [Slack](<https://acme.slack.com/archives/C1/p2>)',
      '-# ⠀⠀🌐 `External` **Thomas** ›',
      '-# ⠀⠀⠀⠀◦ ❶ [Confirm the 12/7 debit was not refunded](<https://x.test/msg2>)',
      '-# ⠀⠀⠀⠀◦ ❷ [Reply in the thread](<https://x.test/msg3>)',
    ].join('\n'))
  })
  test('Discord: one holder with one step; the case\'s name after its key; keycaps when the feed says so', () => {
    const one: Handoff = { key: 'NOCF-142', name: 'Debit check', url: 'https://x.test/case', holders: [{ holder: { session: 'plume' }, steps: [{ move: 'Check it', url: 'https://x.test/m' }] }] }
    expect(discord(one, '🐺', SMALL)).toBe('-# 🐺 [NOCF-142](<https://x.test/case>) **Debit check**\n-# ⠀⠀🤖 **plume** ›\n-# ⠀⠀⠀⠀◦ ❶ [Check it](<https://x.test/m>)')
    expect(discord(one, '🐺', { numbers: 'keycaps', size: 'small' })).toEndWith('◦ 1️⃣ [Check it](<https://x.test/m>)')
  })
  test('Discord: a maintenance task draws ⚙️ before its link, and a link of no icon kind keeps ↗', () => {
    const TASK = 'https://ops.example.com/maintenance_tasks/ui/tasks/CatchUp'
    const both: Handoff = { key: 'A-1', holders: [{ holder: 'you', steps: [{ move: 'Run it', url: 'https://x.test/m1', direct: { url: TASK, label: 'task' } }, { move: 'Merge it', url: 'https://x.test/m2', direct: { url: 'https://github.com/a/b/pull/7', label: 'PR #7' } }] }] }
    expect(discord(both, '🦚', SMALL).split('\n').slice(2)).toEqual([
      `-# ⠀⠀⠀⠀◦ ❶ [Run it](<https://x.test/m1>) ➢ ⚙️ [task](<${TASK}>)`,
      '-# ⠀⠀⠀⠀◦ ❷ [Merge it](<https://x.test/m2>) ➢ [PR #7 ↗](<https://github.com/a/b/pull/7>)',
    ])
  })
  test('Discord: a step with an act draws its label in bold before the move, and its icon and word on the direct link', () => {
    const acted: Handoff = { key: 'A-1', holders: [{ holder: 'you', steps: [
      { move: 'to Ops: the wire cancel answer', url: 'https://x.test/m1', direct: { url: 'https://acme.slack.com/archives/C1/p2', label: 'Slack' }, act: { verb: 'send', via: 'slack' } },
      { move: 'the real $500 return', url: 'https://x.test/m2', direct: { url: 'https://ops.example.com/maintenance_tasks/ui/tasks/Return', label: 'task' }, act: { verb: 'run', via: 'task' } },
      { move: 'cancel fix', url: 'https://x.test/m3', direct: { url: 'https://github.com/a/b/pull/10371', label: 'PR #10371' }, act: { verb: 'merge', via: 'pr' } },
    ] }] }
    expect(discord(acted, '🦚', SMALL).split('\n').slice(2)).toEqual([
      '-# ⠀⠀⠀⠀◦ ❶ **Send Slack** [to Ops: the wire cancel answer](<https://x.test/m1>) ➢ 🔗 [draft](<https://acme.slack.com/archives/C1/p2>)',
      '-# ⠀⠀⠀⠀◦ ❷ **Run task** [the real $500 return](<https://x.test/m2>) ➢ ⚙️ [task](<https://ops.example.com/maintenance_tasks/ui/tasks/Return>)',
      '-# ⠀⠀⠀⠀◦ ❸ **Merge PR** [cancel fix](<https://x.test/m3>) ➢ 🔀 [#10371](<https://github.com/a/b/pull/10371>)',
    ])
  })
  test('Discord: a closed case is one line', () => {
    expect(discord({ key: 'NOCF-142', url: 'https://x.test/case', done: true }, '🐺', SMALL)).toBe('-# 🐺 [NOCF-142](<https://x.test/case>) › ✅ done')
  })
  test('Slack: the same tree at the usual size (its small text, a context block, reads mrkdwn, not this Markdown)', () => {
    expect(slack(NOCF, '🐺', SMALL)).toBe([
      '🐺 [NOCF-142](<https://x.test/case>)',
      '⠀⠀🫵 **You** ›',
      '⠀⠀⠀⠀◦ ❶ [Send the Slack draft asking Thomas to check the 12/7 debit](<https://x.test/msg1>) ➢ 🔗 [Slack](<https://acme.slack.com/archives/C1/p2>)',
      '⠀⠀🌐 `External` **Thomas** ›',
      '⠀⠀⠀⠀◦ ❶ [Confirm the 12/7 debit was not refunded](<https://x.test/msg2>)',
      '⠀⠀⠀⠀◦ ❷ [Reply in the thread](<https://x.test/msg3>)',
    ].join('\n'))
    expect(slack({ key: 'NOCF-142', done: true }, '🐺', SMALL)).toBe('🐺 **NOCF-142** › ✅ done')
  })
  test('a session\'s words cannot open markup or break the subtext', () => {
    const out = discord({ key: 'A-1', holders: [{ holder: { outside: '*bank*' }, steps: [{ move: '[x](y)\n# z' }] }] }, '🦚', SMALL)
    expect(out.split('\n').every(l => l.startsWith('-# '))).toBe(true)
    expect(out).not.toContain('[x](y)')
  })
})
