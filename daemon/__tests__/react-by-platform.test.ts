// The `react` tool posts a reaction where the gateway shows one (Discord) and is a stated no-op where it does not (the Slack gateway): one table over both gateways (each gateway's own `postsReactions`, pinned in gateway-profiles.test.ts). A Slack conversation's chat_id (`slack:…`) goes through the connector instead (connectors/slack/__tests__/runtime.test.ts).
import { afterEach, describe, expect, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { __test as bridgeServerTest } from '../../app/bridge-server.js'
import { notePendingReply, _pendingForTesting, _resetReplyGuardForTesting } from '../../app/reply-guard.js'
import { registry, type SessionInfo } from '../../sessions/registry.js'

process.stderr.write = (() => true) as any

const g = gateway as any
const original = { platform: g.platform, postsReactions: g.postsReactions, react: g.react, unreact: g.unreact }
const set = (key: string, value: unknown) => Object.defineProperty(g, key, { value, configurable: true })
afterEach(() => { set('platform', original.platform); set('postsReactions', original.postsReactions); g.react = original.react; g.unreact = original.unreact })

describe('react tool', () => {
  test.each([
    ['discord', 'reacted', 1],
    ['slack', 'no-op on Slack (reactions disabled)', 0],
  ] as const)('on %s: "%s", %d reaction posted', async (platform, text, posted) => {
    set('platform', platform)
    set('postsReactions', platform === 'discord')
    let calls = 0
    g.react = async () => { calls++ }
    const r = await executeTool('react', { chat_id: '123', message_id: '456', emoji: '👍' })
    expect(r.content[0]!.text).toBe(text)
    expect(calls).toBe(posted)
  })

  test('remove: true takes the bot\'s own reaction off (Discord), and says so; never adds one', async () => {
    set('platform', 'discord')
    set('postsReactions', true)
    const calls: string[] = []
    g.react = async () => { calls.push('react') }
    g.unreact = async (_c: string, _m: string, e: string) => { calls.push(`unreact ${e}`) }
    const r = await executeTool('react', { chat_id: '123', message_id: '456', emoji: '👍', remove: true })
    expect(r.content[0]!.text).toBe('unreacted')
    expect(calls).toEqual(['unreact 👍'])
  })
})

// Regression: Slack's react posts nothing, so the bridge once never let it settle the reply guard, and a session that chose silence on a remark
// in a shared thread was chased anyway. Through the bridge, a Slack react settles an untagged message in the session's own thread.
test('on Slack, a react through the bridge settles the reply guard for an untagged own-thread message', async () => {
  set('platform', 'slack')
  set('postsReactions', false)
  g.react = async () => {}
  const info = { sessionId: 'rbp-s', tmuxName: 'rbp', threadId: 'C1:1700000000.000100', sessionType: 'thread_owner' } as SessionInfo
  registry.set(info.sessionId, info)
  try {
    _resetReplyGuardForTesting()
    notePendingReply(info.sessionId, { chat_id: info.threadId, message_id: '1700000001.000200', user: 'kevin', bot_tagged: 'no' })
    expect(_pendingForTesting().size).toBe(1)
    const conn = { sessionId: info.sessionId, socket: { destroyed: false, write: () => true } } as any
    bridgeServerTest!.handleBridgeMessage(conn, JSON.stringify({ type: 'tool_call', id: 'rbp-1', name: 'react', args: { chat_id: info.threadId, message_id: '1700000001.000200', emoji: 'eyes' } }))
    for (let i = 0; i < 20 && _pendingForTesting().size > 0; i++) await new Promise(r => setTimeout(r, 5))
    expect(_pendingForTesting().size).toBe(0)
  } finally { registry.delete(info.sessionId); _resetReplyGuardForTesting() }
})
