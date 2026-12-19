import { describe, expect, test } from 'bun:test'
import { classicStatus } from '../../shared/home-board-classic.js'
import { slackClassicHomeBlocks } from '../slack-home-classic.js'
import { cachePrTitle, cacheSlackThread } from '../../infra/artifacts.js'
import { __test as classic } from '../../app/home-classic.js'
import { CASES, NOW } from './fixtures/classic-home-board-cases.js'
import golden from './fixtures/slack-home-classic.golden.json'

const TAB_ROWS = 25

// Guards: the Slack Home tab changing how it looks. slack-home-classic.golden.json is the tab as drawn at 61bfa3d5; the board other
// surfaces draw may change without touching it.
describe('the classic Slack Home tab draws as it did at 61bfa3d5', () => {
  for (const c of CASES) {
    test(c.name, () => {
      const board = classic!.buildBoard(c.sessions.slice(0, TAB_ROWS) as never, Math.max(0, c.sessions.length - TAB_ROWS), c.recent.map(r => ({ ...r, description: r.desc })), NOW)
      expect(JSON.stringify(slackClassicHomeBlocks(board), null, 1)).toBe(JSON.stringify((golden as Record<string, unknown>)[c.name], null, 1))
    })
  }
})

// Guards: a label's own `<`, `>` or `&` ending its link early or showing as an entity, and its `*`, `~` or backticks opening markup.
test('every label is escaped: a PR title, an artifact label, a thread summary, a channel name', () => {
  const thread = 'https://acme.slack.com/archives/C0HOST/p1786503000000100'
  cachePrTitle('https://github.com/o/r/pull/8', 'Ship *a* & <b> ~now~')
  cacheSlackThread(thread, 'lunch <today> & `later`')
  const [row] = CASES.find(c => c.name === 'one plain row')!.sessions
  const board = classic!.buildBoard([{
    ...row!,
    watches: [{ prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, title: 'Fix <b> & `code` | pipe > end', lastCheckStatus: 'success' }],
    artifacts: ['https://github.com/o/r/pull/8'],
    contextLinks: [thread, 'slack:channel:C0HOST:a<b>&c'],
  }] as never, 0, [], NOW)
  const context = slackClassicHomeBlocks(board).find(b => b.type === 'context') as { elements: { text: string }[] }
  expect(context.elements[0]!.text.split('\n')).toEqual([
    '• <https://github.com/o/r/pull/7|Fix &lt;b&gt; &amp; code | pipe &gt; end> ✓',
    '• 📎 <https://github.com/o/r/pull/8|Ship a &amp; &lt;b&gt; now>',
    `• 🔗 <${thread}|lunch &lt;today&gt; &amp; later>`,
    '• 🔗 <#C0HOST|a&lt;b&gt;&amp;c>',
  ])
})

// Guards: the tab's two resting words. A reply newer than the operator's last message is "Your turn"; anything else is "Parked"
// (the Home board's own status reads these differently, so the tab must not borrow it).
test('a session is Your turn when it replied after the operator spoke, else Parked', () => {
  const base = { connected: true, live: null, working: false, stuck: null }
  expect(classicStatus({ ...base, lastReplyAt: 5, lastUserMessageAt: 3 })).toBe('your_turn')
  expect(classicStatus({ ...base, lastReplyAt: 3, lastUserMessageAt: 5 })).toBe('idle')
  expect(classicStatus({ ...base })).toBe('idle')
})
