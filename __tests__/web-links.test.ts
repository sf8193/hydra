// Guards: a ticket shows only from what Linear answered about one issue, and only with a Linear address (the page links to it).
import { expect, test } from 'bun:test'
import { recordTicket, ticketsOf } from '../infra/linear-tickets.js'
import { linearTicket } from '../mod/hooks/watch.js'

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
