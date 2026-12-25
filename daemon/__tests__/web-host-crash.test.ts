// After a host goes down, the web board gives each crashed session its own line, since a line is what restarts it.
import { expect, test } from 'bun:test'
import { fixSession } from '../../app/home-actions.js'
import { homeBoardFor } from '../../app/dashboard.js'
import { crashedSessions } from '../../app/web-sessions.js'
import { WebGateway } from '../../gateways/web.js'
import { gateway } from '../../infra/config.js'
import { threadRegistry } from '../../sessions/registry.js'

test('each session a host took down has its own line, under the id that restarts it', async () => {
  const ids = ['host-a', 'host-b']
  for (const id of ids) threadRegistry.threads.set(id, { threadId: id, topic: id, respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
    sessionHistory: [{ sessionId: id, tmuxName: id, originType: 'spawn', startedAt: 1, endedAt: Date.now(), endedAs: 'died from crash', hostDown: true, messageCount: 0, engine: 'claude' }] } as never)
  const drawn = gateway.homeDrawing
  Object.assign(gateway, { homeDrawing: new WebGateway('/unused').homeDrawing })
  try {
    const needs = (await homeBoardFor('', true, 40)).onYou!.needs
    expect(needs.map(n => n.session!.sessionId).sort()).toEqual(ids)
    expect(crashedSessions().sort()).toEqual(ids)
    expect(await fixSession(ids[0]!, 'working', 'sam')).toBe('it has crashed since')
  } finally {
    Object.assign(gateway, { homeDrawing: drawn })
    for (const id of ids) threadRegistry.threads.delete(id)
  }
})
