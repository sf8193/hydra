// bind_session: a session keeps its own thread and also hears another thread or channel, so a message there that no thread's own session takes
// reaches it and not main. Guards: the router's choice between a bound thread and its bound channel, and the refusals that keep one owner per chat.
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { gateway } from '../../infra/config.js'
import * as access from '../../sessions/access.js'
import { transport } from '../../sessions/bridge-transport.js'
import { registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { bindHearing, hearerOf } from '../../app/hears.js'
import './arm-gate.js'

const realStderr = process.stderr.write
const realSend = gateway.send
const ids: string[] = []
let spies: Array<{ mockRestore(): void }> = []
let threadSeq = 9_200_000

const make = (id: string): SessionInfo => {
  ids.push(id)
  const info = {
    sessionId: id, tmuxName: id, topic: 't', threadId: String(++threadSeq), createdAt: Date.now(), lastActive: Date.now(), listening: false,
    engine: 'claude', sessionType: 'thread_owner', parentId: null,
    adapter: Object.assign(new ClaudeEngine(transport), { isAlive: () => true }),
  } as unknown as SessionInfo
  registry.set(id, info)
  registry.setThread(info.threadId, id)
  threadRegistry.set(info.threadId, { threadId: info.threadId, sessionHistory: [], totalMessages: 0, lastHeard: 1 } as any)
  transport.set(id, { sessionId: id, buf: '', socket: { write: () => true, end() {}, destroyed: false } as any })
  return info
}
const inChat = (channelId: string, parentChannelId: string | null = null) => ({ channelId, effectiveThreadId: parentChannelId ? channelId : null, parentChannelId })

beforeEach(() => {
  process.stderr.write = (() => true) as any
  ;(gateway as any).send = async (c: string) => ({ id: 'm', channelId: c })
  spies = [spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: false, isDM: false, parentId: null })) as any), spyOn(access, 'channelPolicy').mockImplementation((() => ({ allowed: true })) as any)]
})
afterEach(() => {
  process.stderr.write = realStderr
  ;(gateway as any).send = realSend
  for (const sp of spies) sp.mockRestore()
  for (const id of ids) { threadRegistry.delete(registry.get(id)?.threadId ?? ''); registry.delete(id); transport.delete(id); transport.messageQueues.delete(id) }
  ids.length = 0
})

describe('bind_session', () => {
  test('main binds a session to a channel and to one thread in it; the thread bind wins there, the channel bind everywhere else', async () => {
    make('acorn'); make('moss')
    await bindHearing('main', { chat_id: 'CH', session: 'acorn' })
    await bindHearing('main', { chat_id: 'T1', session: 'moss' })
    expect(hearerOf(inChat('CH'))?.tmuxName).toBe('acorn')
    expect(hearerOf(inChat('T2', 'CH'))?.tmuxName).toBe('acorn')
    expect(hearerOf(inChat('T1', 'CH'))?.tmuxName).toBe('moss')
    expect(hearerOf(inChat('ELSEWHERE'))).toBeUndefined()
    await bindHearing('main', { chat_id: 'CH', session: 'acorn', unbind: true })
    expect(hearerOf(inChat('CH'))).toBeUndefined()
  })

  test('refused: another session binding for someone else, a chat another session already hears, and another live session\'s own thread', async () => {
    const acorn = make('acorn'); make('moss')
    await expect(bindHearing(acorn.sessionId, { chat_id: 'CH', session: 'moss' })).rejects.toThrow('only main binds another session')
    await bindHearing(acorn.sessionId, { chat_id: 'CH' })
    await expect(bindHearing('main', { chat_id: 'CH', session: 'moss' })).rejects.toThrow('already heard by acorn')
    await expect(bindHearing('main', { chat_id: registry.get('moss')!.threadId, session: 'acorn' })).rejects.toThrow('own thread')
    expect(hearerOf(inChat('CH'))?.tmuxName).toBe('acorn')
  })
})
