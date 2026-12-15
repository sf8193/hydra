import { describe, expect, test } from 'bun:test'
import { slackHomeBlocks } from '../slack-home.js'
import { cachePrTitle, cacheSlackThread } from '../../infra/artifacts.js'
import { __test as dashboardTest } from '../../app/dashboard.js'
import { CASES, NOW } from './fixtures/home-board-cases.js'
import golden from './fixtures/slack-home.golden.json'

const TAB_ROWS = 25

// Guards: the board model changing what the Slack Home tab shows. slack-home.golden.json is what the dashboard wrote for each case at
// 8221e9ef, the commit before the model, when it wrote Block Kit itself; every case but "a scoped board" (which main cannot build) is
// also main's output. Drawn from the model, every case is the same, byte for byte.
describe('the Slack Home tab, drawn from the board, is what the dashboard wrote before', () => {
  for (const c of CASES) {
    test(c.name, () => {
      const board = dashboardTest!.buildBoard(c.sessions.slice(0, TAB_ROWS) as never, Math.max(0, c.sessions.length - TAB_ROWS), c.recent, c.opts?.title, NOW)
      expect(JSON.stringify(slackHomeBlocks(board), null, 1)).toBe(JSON.stringify((golden as Record<string, unknown>)[c.name], null, 1))
    })
  }
})

// Guards: a label's own `<`, `>` or `&` ending its link early or showing as an entity, and its `*`, `~` or backticks opening markup.
// The one change from the old dashboard, which put labels into links as they were: every label is now escaped like the rest of the text.
test('every label is escaped: a PR title, an artifact label, a thread summary, a channel name', () => {
  const thread = 'https://acme.slack.com/archives/C0HOST/p1786503000000100'
  cachePrTitle('https://github.com/o/r/pull/8', 'Ship *a* & <b> ~now~')
  cacheSlackThread(thread, 'lunch <today> & `later`')
  const [row] = CASES.find(c => c.name === 'one plain row')!.sessions
  const board = dashboardTest!.buildBoard([{
    ...row!,
    watches: [{ prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, title: 'Fix <b> & `code` | pipe > end', lastCheckStatus: 'success' }],
    artifacts: ['https://github.com/o/r/pull/8'],
    contextLinks: [thread, 'slack:channel:C0HOST:a<b>&c'],
  }] as never, 0, [], undefined, NOW)
  const context = slackHomeBlocks(board).find(b => b.type === 'context') as { elements: { text: string }[] }
  expect(context.elements[0]!.text.split('\n')).toEqual([
    '• <https://github.com/o/r/pull/7|Fix &lt;b&gt; &amp; code | pipe &gt; end> ✓',
    '• 📎 <https://github.com/o/r/pull/8|Ship a &amp; &lt;b&gt; now>',
    `• 🔗 <${thread}|lunch &lt;today&gt; &amp; later>`,
    '• 🔗 <#C0HOST|a&lt;b&gt;&amp;c>',
  ])
})
