// Guards: a ticket shows only from what Linear answered about one issue, and only with a Linear address (the page links to it).
import { expect, test } from 'bun:test'
import { recordTicket, ticketsOf } from '../infra/linear-tickets.js'
import { noteTalk } from '../connectors/slack/entries.js'
import type { ConversationEntry } from '../connectors/slack/conversation-types.js'
import { linearTicket } from '../mod/hooks/watch.js'
import { discord } from '../shared/gateways/discord.js'

discord.drawsChats = true   // as web's entry: what only a page reads is kept

const url = 'https://linear.app/acme/issue/ENG-7/fix-the-thing'

test('only a single-issue Linear reply becomes a ticket', () => {
  const tool = 'mcp__claude_ai_Linear__get_issue'
  expect(linearTicket(tool, JSON.stringify({ url, title: 'Fix', state: { name: 'Todo' } }))).toEqual({ url, title: 'Fix', status: 'Todo' })
  expect(linearTicket('mcp__linear__list_issues', JSON.stringify({ url, title: 'Fix' }))).toBeUndefined()
  expect(linearTicket(tool, 'Entity not found: Issue')).toBeUndefined()
  expect(linearTicket(tool, 'null')).toBeUndefined()
})

test('a link that is not a Linear issue is refused, and a second lookup replaces the first', () => {
  for (const bad of ['javascript:alert(1)//linear.app/a/issue/ENG-1', 'https://linear.app.evil.test/a/issue/ENG-1'])
    expect(() => recordTicket('web-t', { url: bad, title: 'x' })).toThrow()
  recordTicket('web-t', { url, title: 'Fix', status: 'Todo' })
  recordTicket('web-t', { url, title: 'Fix', status: 'Done' })
  expect(ticketsOf('web-t').map(t => [t.key, t.status])).toEqual([['ENG-7', 'Done']])
})

test('a Slack line is kept as words, not markup', () => {
  const entry = {} as ConversationEntry
  noteTalk(entry, 'Ada', '<@U1> see <https://a.test|the doc> in <#C1|help> &amp; say if a &lt; b', 0)
  expect(entry.talk?.text).toBe('see the doc in help & say if a < b')
  noteTalk(entry, 'Ada', '<!here>', 1)
  expect(entry.talk?.text).toBe('(a tag)')
})
