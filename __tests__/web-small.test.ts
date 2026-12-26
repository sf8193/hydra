// Guards: a late Interrupt reaching a session that finished or was replaced, a draft kept past its sending or its 30 days, and links lost with their session.
import { expect, test } from 'bun:test'
import { _reportsForTesting } from '../app/reply-guard.js'
import { panelOf } from '../app/web-panel.js'
import { interruptTurn } from '../app/web-interrupt.js'
import { keepEndedProgress } from '../sessions/ended-progress.js'
import { registry, threadRegistry, type SessionInfo, type ThreadMetadata } from '../sessions/registry.js'
import { current, written } from '../web/drafts.js'
import { discord } from '../shared/gateways/discord.js'

discord.drawsChats = true   // as web's entry: what only a page reads is kept

test('a press stops only the session shown, while it works', async () => {
  let live: 'working' | 'idle' = 'working', stopped = 0
  const info = { sessionId: 's1', threadId: 'web-a', tmuxName: 't1', createdAt: Date.now(), adapter: { isConnected: () => true, turn: () => ({ live }), interrupt: async () => { stopped++ } } } as unknown as SessionInfo
  registry.set('s1', info)
  registry.setThread('web-a', 's1')
  await interruptTurn('web-a', 'replaced')
  live = 'idle'
  await interruptTurn('web-a', 's1')
  live = 'working'
  info.paused = true
  await interruptTurn('web-a', 's1')
  expect(stopped).toBe(0)
  info.paused = false
  expect(await interruptTurn('web-a', 's1')).toBeUndefined()
  expect(stopped).toBe(1)
  // The clock of a report it owes restarts, so idle alone can't relay the stopped turn.
  info.reportOwedSince = 0
  info.originType = 'spawn'
  info.originFrom = 'boss'
  await interruptTurn('web-a', 's1')
  expect(info.reportOwedSince).toBeGreaterThan(0)
  expect(_reportsForTesting().get('s1')?.idleTrusted).toBe(false)
  // And one that owes none is given none.
  info.reportOwedSince = undefined
  await interruptTurn('web-a', 's1')
  expect(info.reportOwedSince).toBeUndefined()
  registry.delete('s1')
})

test('a draft stays in its own chat, and a sent or month-old one is dropped', () => {
  const day = 86_400_000
  const two = written(written({}, 'a', 'for a', 40 * day), 'b', 'for b', 40 * day)
  expect([two.a?.text, two.b?.text]).toEqual(['for a', 'for b'])
  expect(Object.keys(written(two, 'a', '', 40 * day))).toEqual(['b'])
  expect(Object.keys(current({ old: { text: 'x', at: 0 } }, 40 * day))).toEqual([])
})

test('a thread keeps the links of every session that ended in it', () => {
  const thread = {} as ThreadMetadata
  keepEndedProgress([], thread, { artifacts: ['https://github.com/o/r/pull/1'] }, 0)
  keepEndedProgress([], thread, { contextLinks: ['https://www.notion.so/x'] }, 0)
  expect(thread.links).toEqual({ artifacts: ['https://github.com/o/r/pull/1'], contextLinks: ['https://www.notion.so/x'] })
})

test('a chat with no session still shows its links', () => {
  threadRegistry.set('web-gone', { threadId: 'web-gone', createdAt: 0, sessionHistory: [], links: { artifacts: ['https://github.com/o/r/pull/1'] } } as unknown as ThreadMetadata)
  expect((panelOf('web-gone') as { links: { url: string }[] }).links.map(l => l.url)).toEqual(['https://github.com/o/r/pull/1'])
  threadRegistry.delete('web-gone')
})
