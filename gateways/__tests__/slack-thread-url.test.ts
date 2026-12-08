import { expect, test } from 'bun:test'
import { SlackGateway } from '../slack.js'

// A thread link must carry thread_ts and cid, or Slack opens the channel at that message instead of the thread.
test('getThreadUrl links to the thread, not the message in the channel', async () => {
  const gw = Object.create(SlackGateway.prototype) as SlackGateway
  ;(gw as any)._teamDomain = 'acme'
  expect(await gw.getThreadUrl('D0B6KKFNH4N:1786502966.648539'))
    .toBe('https://acme.slack.com/archives/D0B6KKFNH4N/p1786502966648539?thread_ts=1786502966.648539&cid=D0B6KKFNH4N')
})

test('getMessageUrl links to the message inside its thread; empty for non-thread ids', () => {
  const gw = Object.create(SlackGateway.prototype) as SlackGateway
  ;(gw as any)._teamDomain = 'acme'
  expect(gw.getMessageUrl('D0B6KKFNH4N:1786502966.648539', '1786503000.000100'))
    .toBe('https://acme.slack.com/archives/D0B6KKFNH4N/p1786503000000100?thread_ts=1786502966.648539&cid=D0B6KKFNH4N')
  expect(gw.getMessageUrl('D0B6KKFNH4N', '1786503000.000100')).toBe('')
})

test('a message link with an empty thread ts carries no thread_ts and no cid', () => {
  const gw = Object.create(SlackGateway.prototype) as SlackGateway
  ;(gw as any)._teamDomain = 'acme'
  expect((gw as any).buildMessageUrl('D0B6KKFNH4N', '1786503000.000100', '')).toBe('https://acme.slack.com/archives/D0B6KKFNH4N/p1786503000000100')
})
