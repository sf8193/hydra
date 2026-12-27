import { describe, expect, test } from 'bun:test'
import { createHash } from 'crypto'
import { classicStatus } from '../../shared/home-board-classic.js'
import { classicStatusAccessory, slackClassicHomeBlocks } from '../slack-home-classic.js'
import { HOME_STATUS_ACTION_PREFIX } from '../../shared/constants.js'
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

// Guards: the status button's shape in the tab. A status that acts has no link, a confirm dialog within Slack's limits and the shown
// status as its value (the click handler reads it); a status that does not act, or cannot, is a plain link; the id is per session.
describe('the status button', () => {
  test.each(['disconnected', 'plan_mode', 'resume_prompt', 'unknown_dialog', 'usage_limit', 'login_required'] as const)('%s acts: no link, a confirm dialog, the status as its value', status => {
    const button = classicStatusAccessory(status, 's1', 'https://slack/p1') as { url?: string; value?: string; confirm?: { title: { text: string }; text: { text: string } } }
    expect(button.url).toBeUndefined()
    expect(button.value).toBe(status)
    expect(button.confirm?.title.text.length).toBeLessThanOrEqual(100)
    expect(button.confirm?.text.text.length).toBeLessThanOrEqual(300)
  })

  test('a status the server cannot act on is a plain link; working, blocked, your turn and parked always are', () => {
    const login = classicStatusAccessory('login_required', 's1', 'https://claude.com/oauth', false) as { url?: string; value?: string; confirm?: object }
    expect([login.url, login.value, login.confirm]).toEqual(['https://claude.com/oauth', undefined, undefined])
    for (const status of ['working', 'blocked', 'your_turn', 'idle'] as const) {
      const button = classicStatusAccessory(status, 's1', 'https://slack/p1') as { url?: string; value?: string }
      expect([button.url, button.value]).toEqual(['https://slack/p1', undefined])
    }
  })

  test('a link button carries an action id unique to the session, and no url when there is none', () => {
    expect(classicStatusAccessory('your_turn', 's1', 'https://slack/p1')).toEqual({
      type: 'button',
      action_id: `${HOME_STATUS_ACTION_PREFIX}s1`,
      text: { type: 'plain_text', text: `●${String.fromCharCode(0x2002)}Your turn`, emoji: true },
      style: 'primary',
      url: 'https://slack/p1',
    })
    expect(classicStatusAccessory('working', 's1', '')).not.toHaveProperty('url')
  })
})

// Guards: Slack refusing the whole tab. A view holds at most 100 blocks and a text block 3000 characters; the fullest tab (25 sessions, each
// with progress, links and a status button, 5 recent, a "more" line) must fit.
test('the fullest tab stays within 100 blocks and 3000 characters a text', () => {
  const long = 'word & <b> '.repeat(40)
  const session = (i: number) => ({
    sessionId: `s${i}`, name: `n${i}`, emoji: '🦬', url: 'https://t', parent: { name: 'p', url: 'https://p' }, description: long.slice(0, 80), age: '5m',
    status: { state: 'working' as const, actionable: false, url: 'https://t' },
    progress: { fields: [{ label: 'In flight' as const, text: long.slice(0, 139) }, { label: 'Next' as const, text: long.slice(0, 139) }, ...[1, 2, 3].map(() => ({ label: 'Needs you' as const, text: long.slice(0, 139) }))], prs: [], ci: Array.from({ length: 10 }, (_, k) => ({ url: `https://github.com/o/r/pull/${k}`, number: k, check: 'success' })), age: '5m ago' },
    links: [],
  })
  const recent = Array.from({ length: 5 }, (_, i) => ({ name: `r${i}`, description: long.slice(0, 60), duration: '1h', model: 'opus-5-5', url: 'https://r' }))
  const blocks = slackClassicHomeBlocks({ title: 'Active Sessions', sessions: Array.from({ length: 25 }, (_, i) => session(i)), more: 3, recent, specialists: [], moreSpecialists: 0, at: NOW })
  expect(blocks.length).toBeLessThanOrEqual(100)
  const texts = blocks.flatMap(b => b.type === 'section' ? [b.text.text] : b.type === 'context' ? b.elements.map(e => e.text) : [])
  for (const t of texts) expect(t.length).toBeLessThanOrEqual(3000)
})

// Guards: the classic tab's button changing when the Block Kit pieces it shares with the new tab (gateways/slack-blocks.ts) are touched. The hash is of
// the button for every classic status, acting or not, with and without a link, as drawn before those pieces were shared.
test('the classic status button is byte for byte what it was before the shared Block Kit module', () => {
  const statuses = ['working', 'idle', 'your_turn', 'blocked', 'disconnected', 'login_required', 'usage_limit', 'plan_mode', 'resume_prompt', 'unknown_dialog'] as const
  const buttons = statuses.flatMap(s => [true, false].flatMap(actionable => ['', 'https://x.test/p'].map(url => classicStatusAccessory(s, 's1', url, actionable))))
  expect(buttons).toHaveLength(40)
  expect(createHash('sha1').update(JSON.stringify(buttons)).digest('hex')).toBe('af9395d40b07dbebc6abdb2d3356525c3fd25ba7')
})
