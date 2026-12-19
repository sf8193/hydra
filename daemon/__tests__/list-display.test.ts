// The auto-refreshing /list display — what happens to a tracked message when
// its edit fails.
//
// The invariant under test: the display is persisted, so forgetting a message
// is permanent. Only a message that is really gone may be forgotten; a
// rate-limit or a dropped connection must leave it tracked.

import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { __test as statusTest, handleListIntercept } from '../../app/commands/status.js'
import { registry } from '../../sessions/registry.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { gateway } from '../../infra/config.js'
import { fakeAdapter } from './test-harness.js'

if (!statusTest) throw new Error('status.__test only available under NODE_ENV=test')
const status = statusTest

let origStderrWrite: typeof process.stderr.write
let origEdit: typeof gateway.edit
let origFetchMessages: typeof gateway.fetchMessages
let origRegistryPersist: typeof registry.persist

let editAttempts: string[] = []
let editImpl: (channelId: string, messageId: string, text: string) => Promise<string>

const trackedSessions = new Set<string>()

let origPostHome: unknown
beforeEach(() => {
  origPostHome = (gateway as any).postHome
  ;(gateway as any).postHome = undefined   // these specs are of the text list, which a gateway with no Home board keeps
  origStderrWrite = process.stderr.write
  process.stderr.write = (() => true) as any
  origRegistryPersist = registry.persist
  ;(registry as any).persist = () => {}

  editAttempts = []
  editImpl = async (_c, m) => m
  origEdit = gateway.edit
  origFetchMessages = gateway.fetchMessages
  ;(gateway as any).edit = async (channelId: string, messageId: string, text: string) => {
    editAttempts.push(messageId)
    return editImpl(channelId, messageId, text)
  }
  // The display enriches each row with its thread's latest message; not the
  // subject here, so keep it empty.
  ;(gateway as any).fetchMessages = async () => []

  status.setPersist(() => {})

  // One session on record, so the render has something to walk.
  const info: SessionInfo = {
    sessionId: 'list-sess-drift',
    topic: 'a reasonably wordy topic',
    threadId: 'list-thread-drift',
    createdAt: Date.now(),
    lastActive: Date.now(),
    tmuxName: 'drift',
    listening: false,
    engine: 'claude',
    // A fake, not the real singleton: this file only needs formatSessionEntry
    // to render *something*.
    adapter: fakeAdapter({ usage: () => null }),
    sessionType: 'thread_owner',
  }
  registry.set(info.sessionId, info)
  trackedSessions.add(info.sessionId)
})

afterEach(() => {
  ;(gateway as any).postHome = origPostHome
  status.setTrackedListMsgs([])
  status.resetPersist()
  for (const sid of trackedSessions) registry.delete(sid)
  trackedSessions.clear()
  ;(gateway as any).edit = origEdit
  ;(gateway as any).fetchMessages = origFetchMessages
  ;(registry as any).persist = origRegistryPersist
  process.stderr.write = origStderrWrite
})

describe('auto-refreshing /list display', () => {
  test('a successful edit keeps the message tracked', async () => {
    status.setTrackedListMsgs([{ channelId: 'c1', messageIds: ['m1'] }])

    await status.refreshListDisplay()

    expect(editAttempts).toEqual(['m1'])
    expect(status.trackedListMsgs()).toHaveLength(1)
  })

  test('a rate-limit or over-length rejection does not retire the display', async () => {
    // Over-length became reachable with enough live sessions that the render
    // exceeds the platform limit, which a deep link per row (non-empty on
    // Discord) roughly halves. safeEdit's own truncation is covered in
    // util.test.ts — reaching it through here would need a live tmux session
    // per row, since isAlive gates what the list renders. This asserts the
    // part that is status.ts's to get right: neither rejection may be read as
    // "the message is gone". Forgetting it is permanent — the display would
    // never refresh again.
    for (const [message, code] of [['rate limited', 429], ['Invalid Form Body', 50035]] as const) {
      status.setTrackedListMsgs([{ channelId: 'c1', messageIds: ['m1'] }])
      editImpl = async () => { throw Object.assign(new Error(message), { code }) }

      await status.refreshListDisplay()

      expect(status.trackedListMsgs(), `code ${code}`).toHaveLength(1)
    }
  })

  test('a deleted message is the one case worth forgetting', async () => {
    status.setTrackedListMsgs([{ channelId: 'c1', messageIds: ['m1'] }])
    editImpl = async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }) }

    await status.refreshListDisplay()

    expect(status.trackedListMsgs()).toHaveLength(0)
  })

  test('one dead message does not take the others with it', async () => {
    status.setTrackedListMsgs([
      { channelId: 'c1', messageIds: ['m1'] },
      { channelId: 'c1', messageIds: ['m2'] },
      { channelId: 'c1', messageIds: ['m3'] },
    ])
    editImpl = async (_c, m) => {
      if (m === 'm2') throw Object.assign(new Error('Unknown Message'), { code: 10008 })
      return m
    }

    await status.refreshListDisplay()

    expect(editAttempts.sort()).toEqual(['m1', 'm2', 'm3'])
    expect(status.trackedListMsgs().map(m => m.messageIds[0])).toEqual(['m1', 'm3'])
  })

  test('every chunk of a long list is rewritten, not just the first', async () => {
    for (let n = 0; n < 60; n++) {
      const sid = `list-sess-many-${n}`
      registry.set(sid, {
        sessionId: sid, topic: 'topic', threadId: `list-thread-many-${n}`,
        createdAt: Date.now(), lastActive: Date.now(), tmuxName: `many${n}`, description: `session description number ${n}`,
        listening: false, engine: 'claude', adapter: fakeAdapter({ usage: () => null, liveness: () => 'alive' }),
        sessionType: 'thread_owner',
      } as SessionInfo)
      trackedSessions.add(sid)
    }
    const texts = new Map<string, string>()
    editImpl = async (_c, m) => m
    ;(gateway as any).edit = async (_c: string, m: string, text: string) => { texts.set(m, text); return m }
    const sent: string[] = []
    const origSend = gateway.send
    ;(gateway as any).send = async (_c: string, text: string) => { sent.push(text); return { id: `new${sent.length}` } }
    status.setTrackedListMsgs([{ channelId: 'c1', messageIds: ['a', 'b'] }])

    await status.refreshListDisplay()
    ;(gateway as any).send = origSend

    const [lm] = status.trackedListMsgs()
    const all = [...lm.messageIds.map(id => texts.get(id) ?? sent[Number(id.slice(3)) - 1])].join('\n')
    expect(lm.messageIds.length).toBeGreaterThan(2)
    expect(all).not.toContain('truncated')
    for (let n = 0; n < 60; n++) expect(all).toContain(`many${n}`)
  })

  test('two overlapping refreshes of a growing list send each new chunk once', async () => {
    for (let n = 0; n < 60; n++) {
      const sid = `list-sess-race-${n}`
      registry.set(sid, {
        sessionId: sid, topic: 'topic', threadId: `list-thread-race-${n}`,
        createdAt: Date.now(), lastActive: Date.now(), tmuxName: `race${n}`, description: `session description number ${n}`,
        listening: false, engine: 'claude', adapter: fakeAdapter({ usage: () => null, liveness: () => 'alive' }),
        sessionType: 'thread_owner',
      } as SessionInfo)
      trackedSessions.add(sid)
    }
    let sends = 0
    const origSend = gateway.send
    ;(gateway as any).send = async () => { await Promise.resolve(); return { id: `new${++sends}` } }
    status.setTrackedListMsgs([{ channelId: 'c1', messageIds: ['a'] }])
    await status.refreshListDisplay()
    const expected = sends
    sends = 0
    status.setTrackedListMsgs([{ channelId: 'c1', messageIds: ['a'] }])

    await Promise.all([status.refreshListDisplay(), status.refreshListDisplay()])
    ;(gateway as any).send = origSend

    expect(expected).toBeGreaterThan(0)
    expect(sends).toBe(expected)
  })

  test('a new /list in a channel retires its older lists, so growth sends one new chunk', async () => {
    const origSend = gateway.send
    const origReact = gateway.react
    let sends = 0
    ;(gateway as any).react = async () => {}
    ;(gateway as any).send = async () => ({ id: `new${++sends}` })
    const inbound = { channelId: 'c1', id: 'in1' } as any
    await handleListIntercept(inbound)
    await handleListIntercept(inbound)
    expect(status.trackedListMsgs()).toHaveLength(1)

    for (let n = 0; n < 60; n++) {
      const sid = `list-sess-grow-${n}`
      registry.set(sid, {
        sessionId: sid, topic: 'topic', threadId: `list-thread-grow-${n}`,
        createdAt: Date.now(), lastActive: Date.now(), tmuxName: `grow${n}`, description: `session description number ${n}`,
        listening: false, engine: 'claude', adapter: fakeAdapter({ usage: () => null, liveness: () => 'alive' }),
        sessionType: 'thread_owner',
      } as SessionInfo)
      trackedSessions.add(sid)
    }
    sends = 0
    await status.refreshListDisplay()
    ;(gateway as any).send = origSend
    ;(gateway as any).react = origReact

    const [lm] = status.trackedListMsgs()
    expect(lm.messageIds.length).toBeGreaterThan(1)
    expect(sends).toBe(lm.messageIds.length - 1)
  })

  test('a leftover chunk whose delete is rate-limited stays tracked until it is deleted', async () => {
    let deleteFails = true
    const origDelete = gateway.delete
    ;(gateway as any).delete = async () => { if (deleteFails) throw Object.assign(new Error('rate limited'), { code: 429 }) }
    status.setTrackedListMsgs([{ channelId: 'c1', messageIds: ['a', 'b', 'c'] }])

    await status.refreshListDisplay()
    expect(status.trackedListMsgs()[0].messageIds).toEqual(['a', 'b', 'c'])

    deleteFails = false
    await status.refreshListDisplay()
    ;(gateway as any).delete = origDelete
    expect(status.trackedListMsgs()[0].messageIds).toEqual(['a'])
  })
})

describe('/list grouping', () => {
  const session = (name: string, originFrom?: string): SessionInfo => ({
    sessionId: `list-sess-${name}`, topic: name, threadId: `list-thread-${name}`,
    createdAt: Date.now(), lastActive: Date.now(), tmuxName: name, listening: false,
    engine: 'claude', adapter: fakeAdapter({ usage: () => null }), sessionType: 'thread_owner',
    originType: originFrom ? 'handoff' : undefined, originFrom,
  })

  test('a handoff session whose origin is its own name is still listed', () => {
    const out = status.renderGrouped([{ session: session('haze', 'haze') }])
    expect(out).toContain('`haze`')
  })

  test('every session is printed, whatever its origin chain', () => {
    const names = (es: SessionInfo[]) => status.renderGrouped(es.map(session => ({ session })))
    const chain = names([session('foo'), session('haze', 'foo'), session('reef', 'haze')])
    const cycle = names([session('haze', 'reef'), session('reef', 'haze')])
    for (const n of ['foo', 'haze', 'reef']) expect(chain).toContain(`\`${n}\``)
    for (const n of ['haze', 'reef']) expect(cycle).toContain(`\`${n}\``)
  })
})

describe('the typed `sessions` command and the /sessions slash command are one answer', () => {
  // Guards: two lists of the running sessions on one platform, drawn in two places.
  test('where the gateway posts the Home board, `sessions` posts the board in the sessions layout (the tree, no holder groups), replying to the message, and tracks no text list', async () => {
    const posted: { channelId: string; board: any; replyTo?: string }[] = []
    ;(gateway as any).react = async () => {}
    ;(gateway as any).postHome = async (channelId: string, board: any, replyTo?: string) => { posted.push({ channelId, board, replyTo }) }
    try {
      await handleListIntercept({ channelId: 'c9', id: 'in9' } as any)
    } finally { (gateway as any).postHome = undefined }
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ channelId: 'c9', replyTo: 'in9' })
    expect(posted[0]!.board.layout).toEqual(['tree', 'idle'])
    expect(status.trackedListMsgs().some((m: any) => m.channelId === 'c9')).toBe(false)
  })
})
