// A session's message counts: everything it receives, whatever the path, counted once where the delivery is handed over; what it sends;
// the owner's part of both; the one line every surface prints; and a record from before the tally, which still loads and says what it knows.
import { describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test'
import { gateway } from '../../infra/config.js'
import * as access from '../../sessions/access.js'
import { transport } from '../../sessions/bridge-transport.js'
import { registry, threadRegistry, type SessionInfo, type ThreadSessionEntry } from '../../sessions/registry.js'
import { countsOf, formatMessageCounts, launchCounts, newTally, noteSent } from '../../sessions/message-tally.js'
import { ClaudeEngine } from '../../engines/claude-engine.js'
import { fakeCodexAdapter } from './test-harness.js'
import { deliverToSession, deliverToTarget } from '../../app/targets.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { deliverUserMessage, tryTypedDelivery, _resetDelivery } from '../../app/typed-delivery.js'
import { _setIO, type PaneProbeIO } from '../../app/pane-probe.js'
import * as protocolRegistry from '../../sessions/protocol-registry.js'
import * as slackRuntime from '../../connectors/slack/runtime.js'
import { notifyParentOfEnd } from '../../app/parent-notice.js'
import { __test } from '../../app/protocol-runner.js'
import './arm-gate.js'
import { LOCAL_HOST } from '../../shared/host-protocol.js'

const realStderr = process.stderr.write
const realSend = gateway.send
const ids: string[] = []
let spies: Array<{ mockRestore(): void }> = []
let threadSeq = 9_100_000

const make = (id: string, over: Record<string, unknown> = {}): SessionInfo => {
  ids.push(id)
  const info = {
    sessionId: id, tmuxName: `${id}-tmux`, topic: 't', threadId: String(++threadSeq), createdAt: Date.now(), lastActive: Date.now(), listening: false,
    engine: 'claude', sessionType: 'thread_owner', parentId: null, ...launchCounts(null, 'handoff', false),
    adapter: Object.assign(new ClaudeEngine(transport), { liveness: () => 'alive' }), ...over,
  } as unknown as SessionInfo
  registry.set(id, info)
  registry.setThread(info.threadId, id)
  threadRegistry.set(info.threadId, { threadId: info.threadId, sessionHistory: [], totalMessages: 0, lastHeard: 1 } as any)
  transport.set(id, { sourceHost: LOCAL_HOST, sessionId: id, buf: '', socket: { write: () => true, end() {}, destroyed: false } as any })
  return info
}
const child = (id: string, parent: SessionInfo, over: Record<string, unknown> = {}) => make(id, { parentId: parent.sessionId, ...launchCounts(parent.sessionId, 'handoff', false), ...over })
const tick = () => new Promise(r => setTimeout(r, 0))
const note = (content: string, meta: Record<string, string>, extra: Record<string, unknown> = {}) => ({ type: 'notification' as const, content, meta, ...extra })
const person = { chat_id: 'c', message_id: 'm1', user: 'pat', user_id: '1023', ts: 't' }
const system = { chat_id: 'c', message_id: '', user: 'system', user_id: 'system', ts: 't' }

beforeEach(() => {
  process.stderr.write = (() => true) as any
  ;(gateway as any).send = async (c: string) => ({ id: 'm', channelId: c })
  spies = [spyOn(gateway, 'fetchChannel').mockImplementation((async (id: string) => ({ id, isThread: true, isDM: false, parentId: 'p' })) as any), spyOn(access, 'channelPolicy').mockImplementation((() => ({ allowed: true })) as any)]
})
afterEach(() => {
  process.stderr.write = realStderr
  ;(gateway as any).send = realSend
  _resetDelivery()
  for (const sp of spies) sp.mockRestore()
  for (const id of ids) { threadRegistry.delete(registry.get(id)?.threadId ?? ''); registry.delete(id); transport.delete(id); transport.messageQueues.delete(id) }
  ids.length = 0
  delete process.env.HYDRA_TYPED_DELIVERY_MODE
})

describe('every path in counts once, where the message is handed to the session', () => {
  test('chat a person typed into the session thread, through the router\'s channel delivery', async () => {
    const s = make('a')
    process.env.HYDRA_TYPED_DELIVERY_MODE = 'off'
    await deliverUserMessage('a', 'hi', person, () => transport.sendOrQueue('a', note('hi', person)))
    await tick()
    expect(s.messageCount).toBe(1)
    expect(threadRegistry.get(s.threadId)!.totalMessages).toBe(1)
  })

  test('a message typed into the pane counts there; a paste that failed counts only when the channel then takes it', async () => {
    const s = make('b')
    let pasteOk = true
    _setIO({ capturePaneTail: async () => '❯ \nctx: 1%', pastePrompt: async () => pasteOk } as unknown as PaneProbeIO)
    expect(await tryTypedDelivery(s, 'typed', person)).toBe(true)
    expect(s.messageCount).toBe(1)
    pasteOk = false
    expect(await tryTypedDelivery(s, 'typed again', person)).toBe(false)
    expect(s.messageCount).toBe(1)
    transport.sendOrQueue('b', note('typed again', person))   // the router's fallback to the channel
    await tick()
    expect(s.messageCount).toBe(2)
  })

  test('the spawn prompt: the first message, and the owner\'s when the session has one', () => {
    expect(launchCounts('p', 'spawn', true)).toEqual({ messageCount: 1, messageTally: { owned: true, fromOwner: 1, sent: 0, toOwner: 0, toPeople: 0 } })
    expect(launchCounts('p', 'fork', true)).toEqual({ messageCount: 1, messageTally: { owned: true, fromOwner: 1, sent: 0, toOwner: 0, toPeople: 0 } })
    expect(launchCounts(null, 'spawn', false)).toEqual({ messageCount: 1, messageTally: { owned: false, fromOwner: 0, sent: 0, toOwner: 0, toPeople: 0 } })
    // A person's fork of a session that has an owner: the prompt is the person's, not the owner's.
    expect(launchCounts('p', 'fork', false)).toEqual({ messageCount: 1, messageTally: { owned: true, fromOwner: 0, sent: 0, toOwner: 0, toPeople: 0 } })
    // A handoff or a recovery starts with hydra's own prompt, which is no one's message.
    expect(launchCounts('p', 'handoff', true).messageCount).toBe(0)
    expect(launchCounts('p', 'resurrect', true).messageCount).toBe(0)
  })

  test('send_to_thread from another session, public and private', async () => {
    const parent = make('pa'); const kid = child('ka', parent)
    await executeTool('send_to_thread', { target: parent.tmuxName, type: 'progress', text: 'public' }, kid.sessionId)
    await tick()
    expect(parent.messageCount).toBe(1)
    await executeTool('send_to_thread', { target: 'parent', type: 'result', text: 'private', visibility: 'private' }, kid.sessionId)
    await tick()
    expect(parent.messageCount).toBe(2)
    expect(kid.messageTally).toMatchObject({ sent: 2, toOwner: 2, toPeople: 0 })
  })

  test('hydra deliver, a scheduled delivery and the Slack connector all land through deliverToTarget', async () => {
    const s = make('d')
    for (const source of ['cli-deliver', 'schedule', 'slack']) {
      const r = await deliverToTarget({ to: `thread:${s.threadId}` }, `from ${source}`, { initiator: source, source, queue: true })
      expect(r).toMatchObject({ ok: true })
    }
    expect(s.messageCount).toBe(3)
  })

  test('a message delivered through the layers (deliver, then the transport) is one', async () => {
    const s = make('e')
    const r = await deliverToSession(s, 'once', { initiator: 'x', queue: true })
    expect(r.ok).toBe(true)
    expect(s.messageCount).toBe(1)
  })

  test('a login outage\'s redelivery of a message already counted is not a second message', async () => {
    const s = make('f')
    transport.sendOrQueue('f', note('lost turn', person))
    transport.sendOrQueue('f', note('lost turn', person, { again: true }))
    await tick()
    expect(s.messageCount).toBe(1)
  })

  test('a notice hydra wrote is no message', async () => {
    const s = make('g')
    const a = make('g2')
    __test!.notifyParticipant({ threadId: 'c', phase: 'p', currentRound: 1, rounds: 1, participants: new Map(), protocol: { display: 'D', phases: {}, notifications: {} } } as any, 'g', 'your turn')
    transport.sendOrQueue('g2', note('[system] nudge', system))
    await tick()
    expect(s.messageCount).toBe(0)
    expect(a.messageCount).toBe(0)
  })

  test('a notice delivered by the deliver path opens with [system] or [hydra] and is no message; a relayed worker message is', async () => {
    const s = make('n')
    await deliverToSession(s, '[system] your binding ended', { initiator: 'slack-watch', source: 'slack-watch', queue: true })
    await deliverToSession(s, '[hydra] w ended its turn, and left no text', { initiator: 'x', queue: true })
    expect(s.messageCount).toBe(0)
    transport.sendOrQueue('n', note('[last message from w, relayed by hydra: it ended its turn] words', { ...person, user_id: 'session' }))
    await tick()
    expect(s.messageCount).toBe(1)
  })

  test('Codex: a message buffered for the next turn counts when accepted; the buffer\'s flush, which is only a carrier, adds none', async () => {
    const calls: string[] = []
    const s = make('h', { engine: 'codex', adapter: fakeCodexAdapter({ calls, isConnected: () => true }) })
    await deliverToSession(s, 'low priority', { initiator: 'pr-watch', lowPriority: true, queue: true })
    expect(s.messageCount).toBe(1)
    const carrier = await deliverToSession(s, 'a person speaks', { initiator: 'x', meta: person, queue: true })
    expect(carrier.ok).toBe(true)
    expect(s.messageCount).toBe(2)
  })
})

describe('what a session sends, and the owner\'s part', () => {
  test('a send_to_thread counts once for the sender and once for the receiver; to the owner it also counts as to owner', async () => {
    const parent = make('pb'); const kid = child('kb', parent); const other = make('ob')
    await executeTool('send_to_thread', { target: parent.tmuxName, type: 'progress', text: 'to owner' }, kid.sessionId)
    await executeTool('send_to_thread', { target: other.tmuxName, type: 'progress', text: 'to other' }, kid.sessionId)
    await executeTool('send_to_thread', { target: kid.tmuxName, type: 'progress', text: 'to child' }, parent.sessionId)
    await tick()
    expect(kid.messageTally).toEqual({ owned: true, fromOwner: 1, sent: 2, toOwner: 1, toPeople: 0 })
    expect(kid.messageCount).toBe(1)
    expect(parent.messageTally).toEqual({ owned: false, fromOwner: 0, sent: 1, toOwner: 0, toPeople: 0 })
    expect(parent.messageCount).toBe(1)   // a child's message is not the owner's
    expect(other.messageCount).toBe(1)
    expect(other.messageTally!.fromOwner).toBe(0)
  })

  test('a protocol turn handed to the next actor is a message that actor receives, from the advancer; the advancer\'s send was counted on advance', async () => {
    const owner = make('pf'); const kid = child('kf', owner); const other = make('of')
    const run = (actor: string) => ({ threadId: 'c', phase: 'p', currentRound: 1, rounds: 1, participants: new Map([['a', actor]]), protocol: { display: 'D', phases: { p: { actor: 'a' } }, phaseInteraction: () => undefined, windowMs: () => undefined, notifications: { onTurn: () => 'TURN' } } }) as any
    __test!.notifyNextActor(run(kid.sessionId), 'words', owner.sessionId)   // the owner advanced; the child takes the turn
    __test!.notifyNextActor(run(other.sessionId), 'words', kid.sessionId)
    __test!.notifyNextActor(run(other.sessionId), 'words')                   // a turn no session advanced (a timeout, a person): hydra's own notice
    await tick()
    expect(kid.messageCount).toBe(1)
    expect(kid.messageTally).toMatchObject({ fromOwner: 1 })
    expect(other.messageCount).toBe(1)
    expect(other.messageTally!.fromOwner).toBe(0)
  })

  test('list_sessions: messages stays the number it was; message_counts is the line', async () => {
    const parent = make('pg'); const kid = child('kg', parent, { messageCount: 4, messageTally: { owned: true, fromOwner: 3, sent: 2, toOwner: 1, toPeople: 0 } })
    const rows = JSON.parse(((await executeTool('list_sessions', {}, 'main')).content[0] as { text: string }).text) as { name: string; messages: unknown; message_counts: unknown }[]
    const row = rows.find(r => r.name === kid.tmuxName)!
    expect(row.messages).toBe(4)
    expect(row.message_counts).toBe(countsOf(kid))
    expect(String(row.message_counts)).toContain('from pg-tmux 3')
  })

  test('a reply into chat is a send; into the owner\'s own thread it is a send to the owner', async () => {
    const parent = make('pc'); const kid = child('kc', parent)
    await executeTool('reply', { chat_id: kid.threadId, text: 'in my thread' }, kid.sessionId)
    expect(kid.messageTally).toMatchObject({ sent: 1, toOwner: 0, toPeople: 1 })
    await executeTool('reply', { chat_id: parent.threadId, text: 'in the owner thread' }, kid.sessionId)
    expect(kid.messageTally).toMatchObject({ sent: 2, toOwner: 1, toPeople: 2 })
    expect(kid.messageCount).toBe(0)   // a reply is not a message it received
  })

  test('an advance into a protocol thread is a send', async () => {
    const kid = child('ka2', make('pa2'), { capabilities: ['protocol_context'] })
    spies.push(spyOn(protocolRegistry, 'dispatchAdvance').mockResolvedValue({ ok: true, sentIds: ['1'] }))
    await executeTool('advance', { content: 'my turn' }, kid.sessionId)
    expect(kid.messageTally).toMatchObject({ sent: 1, toOwner: 0, toPeople: 0 })   // posted for the protocol, not a reply to people
  })

  test('a reply into a Slack conversation is a send to people, never to the owner', async () => {
    const parent = make('ps'); const kid = child('ks', parent)
    spies.push(spyOn(slackRuntime, 'replyInConversation').mockImplementation((async () => 'posted') as any))
    await executeTool('reply', { chat_id: 'slack:C0ABC:1793732224.093059', text: 'answer' }, kid.sessionId)
    expect(kid.messageTally).toMatchObject({ sent: 1, toOwner: 0, toPeople: 1 })
  })

  test('hydra deliver run from a session is that session\'s send', async () => {
    const parent = make('pd'); const kid = child('kd', parent)
    await deliverToSession(parent, 'from the child', { initiator: 'kd', sender: kid.sessionId, queue: true })
    expect(kid.messageTally).toMatchObject({ sent: 1, toOwner: 1, toPeople: 0 })
    expect(parent.messageTally!.fromOwner).toBe(0)
  })

  test('the spawner\'s send to its child is from the owner', async () => {
    const parent = make('pe'); const kid = child('ke', parent)
    await deliverToSession(kid, 'do it', { initiator: 'pe', sender: parent.sessionId, queue: true })
    expect(kid.messageTally!.fromOwner).toBe(1)
    expect(kid.messageCount).toBe(1)
  })
})

describe('the line every surface prints', () => {
  const owned = { messageCount: 14, messageTally: { owned: true, fromOwner: 9, sent: 6, toOwner: 3, toPeople: 2 } }
  test('a session with an owner tells the owner\'s part of each side, naming the owner for a reader who is not the owner', () => {
    expect(formatMessageCounts(owned, { owner: 'hydra-pm' })).toBe('📨 14 (from hydra-pm 9) · 📤 6 (to hydra-pm 3) · 💬 2 · 20 total')
    expect(formatMessageCounts(owned)).toBe('📨 14 (from owner 9) · 📤 6 (to owner 3) · 💬 2 · 20 total')   // an owner whose record is gone
  })
  test('the owner reads it as "me"', () => {
    expect(formatMessageCounts(owned, { viewer: 'owner', ctx: '42%' })).toBe('📨 14 (from me 9) · 📤 6 (to me 3) · 💬 2 · 20 total · ctx 42%')
  })
  test('an owner share that is all of a direction drops the parenthesis, a partial one keeps it, a zero one shows none: both directions, "me" and a name', () => {
    const t = (fromOwner: number, received: number, toOwner: number, sent: number) => ({ messageCount: received, messageTally: { owned: true, fromOwner, sent, toOwner, toPeople: 0 } })
    const me = { viewer: 'owner' as const }, named = { owner: 'hydra-pm' }
    // all
    expect(formatMessageCounts(t(2, 2, 2, 2), me)).toBe('📨 2 from me · 📤 2 to me · 💬 0 · 4 total')
    expect(formatMessageCounts(t(2, 2, 2, 2), named)).toBe('📨 2 from hydra-pm · 📤 2 to hydra-pm · 💬 0 · 4 total')
    // all on one side, partial on the other
    expect(formatMessageCounts(t(2, 2, 1, 2), me)).toBe('📨 2 from me · 📤 2 (to me 1) · 💬 0 · 4 total')
    expect(formatMessageCounts(t(1, 2, 2, 2), named)).toBe('📨 2 (from hydra-pm 1) · 📤 2 to hydra-pm · 💬 0 · 4 total')
    // partial
    expect(formatMessageCounts(t(9, 14, 3, 6), me)).toBe('📨 14 (from me 9) · 📤 6 (to me 3) · 💬 0 · 20 total')
    // zero (including nothing at all in the direction)
    expect(formatMessageCounts(t(0, 5, 0, 5), me)).toBe('📨 5 · 📤 5 · 💬 0 · 10 total')
    expect(formatMessageCounts(t(0, 5, 0, 0), named)).toBe('📨 5 · 📤 0 · 💬 0 · 5 total')
    // the operator's example
    expect(formatMessageCounts({ messageCount: 2, messageTally: { owned: true, fromOwner: 2, sent: 2, toOwner: 2, toPeople: 0 } }, { viewer: 'owner', ctx: '13%' })).toBe('📨 2 from me · 📤 2 to me · 💬 0 · 4 total · ctx 13%')
  })
  test('a session with no owner has no owner parts', () => {
    expect(formatMessageCounts({ messageCount: 14, messageTally: { owned: false, fromOwner: 0, sent: 6, toOwner: 0, toPeople: 2 } }, { ctx: '42%' })).toBe('📨 14 · 📤 6 · 💬 2 · 20 total · ctx 42%')
  })
  test('a record from before the tally says what it knows: the received, and that sends are unknown', () => {
    expect(formatMessageCounts({ messageCount: 14 })).toBe('📨 14 · 📤 unknown')
    expect(formatMessageCounts({})).toBe('📨 0 · 📤 unknown')
    expect(formatMessageCounts({ messageCount: 3 }, { ctx: '9%' })).toBe('📨 3 · 📤 unknown · ctx 9%')
  })
  test('countsOf names the live owner', () => {
    const parent = make('pg'); const kid = child('kg', parent, { messageCount: 1, messageTally: { owned: true, fromOwner: 1, sent: 0, toOwner: 0, toPeople: 0 } })
    expect(countsOf(kid)).toBe('📨 1 from pg-tmux · 📤 0 · 💬 0 · 1 total')
  })
  test('the parent\'s end notice reads from the owner\'s side and carries the session\'s last context', async () => {
    const parent = make('pf')
    const kid = child('kf', parent, { messageCount: 4, messageTally: { owned: true, fromOwner: 2, sent: 1, toOwner: 1, toPeople: 1 }, adapter: { usage: () => ({ percent: 42 }) } })
    const sent: string[] = []
    ;(gateway as any).send = async (c: string, t: string) => { sent.push(`${c}|${t}`); return { id: 'm', channelId: c } }
    notifyParentOfEnd(kid, 'killed', 'done')
    await tick()
    expect(sent.join('\n')).toContain('(📨 4 (from me 2) · 📤 1 to me · 💬 1 · 5 total · ctx 42%)')
  })
})

describe('an old record', () => {
  test('loads, counts what it receives and no sends, and is shown as that', async () => {
    const old = make('old', { messageCount: 14 })
    delete (old as any).messageTally
    transport.sendOrQueue('old', note('hi', person))
    await tick()
    noteSent(old)
    expect(old.messageCount).toBe(15)
    expect(old.messageTally).toBeUndefined()
    expect(formatMessageCounts(old)).toBe('📨 15 · 📤 unknown')
  })
  test('what the new build writes is plain JSON the old build reads: the count keeps its name and meaning, the tally is one extra field', () => {
    const s = make('rt', { messageCount: 3, messageTally: { owned: true, fromOwner: 1, sent: 2, toOwner: 1, toPeople: 0 } })
    const back = JSON.parse(JSON.stringify(s, (k, v) => (k === 'adapter' ? undefined : v)))
    expect(back.messageCount).toBe(3)
    expect(Object.keys(back).filter(k => k.startsWith('message'))).toEqual(['messageCount', 'messageTally'])
  })
  test('a thread-history entry from before the tally formats too, and closing a session keeps its tally', () => {
    const entry = { sessionId: 'x', messageCount: 7 } as ThreadSessionEntry
    expect(formatMessageCounts(entry)).toBe('📨 7 · 📤 unknown')
    const th = { threadId: 'th-close', sessionHistory: [{ sessionId: 's', messageCount: 0 }], totalMessages: 0 } as any
    threadRegistry.set('th-close', th)
    threadRegistry.closeHistoryEntry('th-close', { sessionId: 's', messageCount: 5, messageTally: { owned: false, fromOwner: 0, sent: 2, toOwner: 0, toPeople: 0 } } as SessionInfo)
    expect(formatMessageCounts(th.sessionHistory[0])).toBe('📨 5 · 📤 2 · 💬 0 · 7 total')
    const live = { owned: false, fromOwner: 0, sent: 2, toOwner: 0, toPeople: 0 }
    th.sessionHistory[0].messageTally = undefined; th.sessionHistory[0].endedAt = undefined
    threadRegistry.closeHistoryEntry('th-close', { sessionId: 's', messageTally: live } as SessionInfo)
    live.sent++   // a revived session goes on counting; its closed entry does not move
    expect(th.sessionHistory[0].messageTally.sent).toBe(2)
    threadRegistry.delete('th-close')
  })
})
