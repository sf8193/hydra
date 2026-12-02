import { describe, test, expect, beforeEach, afterEach, jest } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { STATE_DIR, gateway } from '../../../infra/config.js'
import { noteMainChannel } from '../../../sessions/main.js'
import { registry } from '../../../sessions/registry.js'
import { setSpecialistThread, _reloadSpecialists } from '../../../sessions/specialists.js'
import { _setHydraConfigForTesting } from '../../../infra/hydra-config.js'
import {
  getConversationTable, TOOL_BIND_MAX, bindConversation, unbindConversation, formatConversations, formatConversationsFor, operatorBind, slackConversationHealth, slackRuntimeDeps, placeFileFor, parseConversation, replyInConversation, targetFor, startConversationTable, stopConversationTable,
} from '../runtime.js'
import { heldBySession } from '../watch.js'
import type { UploadResult } from '../files.js'
import { slackTokens } from '../connections.js'
import { readEvents } from '../../../cli/events.js'
import { listIdempotencyEntries, clearIdempotency, recordPostedReply } from '../../../infra/idempotency.js'
import { sessionCapabilities, isSpecialistOccupant, isToolAllowed, advertiseTools } from '../../../sessions/tool-surface.js'
import { emit } from '../../../infra/event-bus.js'
import { transport } from '../../../sessions/bridge-transport.js'
import { handleCLIRequest } from '../../../app/cli-handler.js'
import { executeTool } from '../../../app/bridge-dispatch.js'
import { alsoHeard, BASE, hydra, view } from './slack-config.js'
import { tokenEnvNames } from '../../../config/token-vars.js'
import { defaultSlackApp } from '../../../config/types.js'
import { registerSpawnVars } from '../../../shared/spawn-env.js'
import { fakeAdapter } from '../../../daemon/__tests__/test-harness.js'
import * as slackTargets from '../../../app/targets.js'
import { bindSlackDelivery } from '../runtime.js'
import { reactionDeps } from '../reactions.js'
import '../../../daemon/__tests__/arm-gate.js'
import { bindToolSurface } from '../../../sessions/tool-surface.js'
bindToolSurface()
bindSlackDelivery(slackTargets)

process.stderr.write = (() => true) as any

const FOOD = 'food-t'
const FOOD_THREAD = 'food-thread-1'
const OPS = 'ops-t'
const OPS_THREAD = 'ops-thread-1'
const TOML = `${BASE}
[people.olive]
addresses = ["slack:UOWNER"]
roles = ["owner"]
[specialists.${FOOD}]
workdir = "/w/food"
reachable_by = ["role:anyone"]
[[rules]]
place = "slack:C1"
target = "specialist:${FOOD}"
[specialists.${OPS}]
workdir = "/w/ops"
reachable_by = ["role:owner"]
[[rules]]
place = "slack:C2"
target = "specialist:${OPS}"
`
let current = TOML
function configure(toml = TOML, over: Parameters<typeof view>[1] = {}) {
  current = toml
  _setHydraConfigForTesting(hydra(toml))
  const v = view(toml, { maxConversations: 3, ...over })
  slackRuntimeDeps.view = () => v
}
const food = { threadId: FOOD_THREAD }
const stranger = { threadId: 'some-other-thread' }
let n = 0
const req = (command: string, params: Record<string, unknown>) => ({ type: 'cli', command, id: `sw-${++n}`, params })

const sessionIds: string[] = []
const realPost = slackRuntimeDeps.post
const realUpload = slackRuntimeDeps.upload
const posts: string[] = []
const fakePost = (fail?: number) => { posts.length = 0; let n = 0; slackRuntimeDeps.post = async (c, t, text) => { if (++n === fail) throw new Error('ratelimited'); posts.push(`${c}|${t ?? '-'}|${text}`); return `${n}.000001` } }
const session = (id: string, threadId: string) => {
  sessionIds.push(id)
  registry.set(id, { sessionId: id, tmuxName: id, threadId, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() } as any)
}
beforeEach(() => {
  configure()
  // hydra.toml declares the recipes; the daemon keeps only where each one lives
  setSpecialistThread(FOOD, FOOD_THREAD)
  setSpecialistThread(OPS, OPS_THREAD)
})
afterEach(() => {
  for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs)
  for (const s of sessionIds.splice(0)) registry.delete(s)
  _setHydraConfigForTesting(undefined)
  rmSync(join(STATE_DIR, 'specialist-threads.json'), { force: true })
  _reloadSpecialists()
  slackRuntimeDeps.view = () => null
  slackRuntimeDeps.post = realPost
  slackRuntimeDeps.upload = realUpload
  rmSync(join(STATE_DIR, 'slack-watches.json'), { force: true })
})

describe('the specialist capability', () => {
  test("only a session in a hydra.toml specialist's thread has the conversation tools", () => {
    expect(isSpecialistOccupant(food)).toBe(true)
    expect(isSpecialistOccupant(stranger)).toBe(false)
    expect(sessionCapabilities({ ...food, capabilities: [], engine: 'claude' } as any).has('conversations')).toBe(true)
    expect(sessionCapabilities({ ...stranger, capabilities: [], engine: 'claude' } as any).has('conversations')).toBe(false)

    const add = (id: string, threadId: string) => {
      sessionIds.push(id)
      registry.set(id, { sessionId: id, tmuxName: id, threadId, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() } as any)
    }
    add('sw-in-specialist', FOOD_THREAD)
    add('sw-elsewhere', 'some-other-thread')
    expect(isToolAllowed('sw-in-specialist', 'bind_conversation')).toBe(true)
    expect(isToolAllowed('sw-in-specialist', 'unbind_conversation')).toBe(true)
    expect(isToolAllowed('sw-elsewhere', 'bind_conversation')).toBe(false)
    expect(isToolAllowed('main', 'bind_conversation')).toBe(false)
  })

  test('a specialist with a session record but not in hydra.toml is granted nothing', () => {
    configure(BASE)
    expect(isSpecialistOccupant(food)).toBe(false)
  })
})

describe('any session listens to a Slack thread: bound to its own thread', () => {
  const MINE = '1552619225032425525'
  const OTHER = '1552619225032425526'
  test('a thread session gets the conversation tools once Slack is connected; a protocol guest and an unconnected install do not', async () => {
    session('sw-listener', MINE)
    expect(isToolAllowed('sw-listener', 'bind_conversation')).toBe(true)
    expect(isToolAllowed('sw-listener', 'unbind_conversation')).toBe(true)
    sessionIds.push('sw-guest')
    registry.set('sw-guest', { sessionId: 'sw-guest', tmuxName: 'sw-guest', threadId: MINE, sessionType: 'thread_guest', engine: 'claude', createdAt: Date.now() } as any)
    expect(isToolAllowed('sw-guest', 'bind_conversation')).toBe(false)
    await expect(bindConversation({ threadId: MINE, sessionType: 'thread_guest' }, 'slack:C9:1.000001')).rejects.toThrow('no thread to bind')
    configure(TOML.replace(/\[slack\.apps\.default\][^[]*/, ''))
    expect(sessionCapabilities({ threadId: MINE, sessionType: 'thread_owner', capabilities: [], engine: 'claude' } as any).has('conversations')).toBe(false)
    await expect(bindConversation({ threadId: MINE }, 'slack:C9:1.000001')).rejects.toThrow('Slack is not connected')
  })

  test('it binds a thread anywhere to itself, sees it in list_watches, lets go of it; another session can neither unbind nor take it', async () => {
    expect(await bindConversation({ threadId: MINE }, 'slack:C9:1793732224.093059')).toContain('is bound to this session')
    expect(getConversationTable().get('C9', '1793732224.093059')).toMatchObject({ specialist: MINE, mentionedBy: 'tool' })
    expect(formatConversationsFor({ threadId: MINE }).join()).toContain('slack:C9:1793732224.093059')
    expect(formatConversationsFor({ threadId: OTHER })).toEqual([])
    expect(() => unbindConversation({ threadId: OTHER }, 'slack:C9:1793732224.093059')).toThrow(`is bound to ${MINE}, not ${OTHER}`)
    await expect(bindConversation({ threadId: OTHER }, 'slack:C9:1793732224.093059')).rejects.toThrow(`is bound to ${MINE}; only the operator moves it`)
    expect(unbindConversation({ threadId: MINE }, 'slack:C9:1793732224.093059')).toBe('slack:C9:1793732224.093059 is unbound')
  })

  test('a session hosted in a Slack thread binds a thread to itself as a thread, not a specialist', async () => {
    const SLACK = 'D0BE3RB4Y00:1792616731.235729'
    session('sw-slack', SLACK)
    expect(isToolAllowed('sw-slack', 'bind_conversation')).toBe(true)
    expect(await bindConversation({ threadId: SLACK }, 'slack:C9:1793732224.093060')).toContain('is bound to this session')
    expect(getConversationTable().get('C9', '1793732224.093060')).toMatchObject({ specialist: SLACK, mentionedBy: 'tool' })
    expect(unbindConversation({ threadId: SLACK }, 'slack:C9:1793732224.093060')).toBe('slack:C9:1793732224.093060 is unbound')
  })

  test("a session never binds another hydra session's own thread, however the conversation is spelled", async () => {
    const SLACK = 'D0BE3RB4Y00:1792616731.235729'
    session('sw-slack', SLACK)
    session('sw-host', 'C9:1793732224.093060')
    registry.setThread('C9:1793732224.093060', 'sw-host')
    try {
      for (const c of ['slack:C9:1793732224.093060', 'slack:C9:1793732224.09306', 'slack:default:C9:1793732224.093060'])
        await expect(bindConversation({ threadId: SLACK }, c)).rejects.toThrow("is a hydra session's own thread")
      await expect(operatorBind('slack:C9:1793732224.093060', `thread:${SLACK}`)).rejects.toThrow("is a hydra session's own thread")
      await expect(operatorBind('slack:C9:1793732224.093060', 'main')).rejects.toThrow("is a hydra session's own thread")
    } finally { registry.deleteThread('C9:1793732224.093060') }
  })

  test("no bind path takes a hydra session's own thread, whatever it binds to: a specialist, main or a session", async () => {
    const HOST = 'C1:5.000009'
    session('sw-host', HOST)
    registry.setThread(HOST, 'sw-host')
    try {
      await expect(bindConversation(food, 'slack:C1:5.000009')).rejects.toThrow("is a hydra session's own thread")
      for (const to of [`specialist:${FOOD}`, 'main'])
        await expect(operatorBind('slack:C1:5.000009', to)).rejects.toThrow("is a hydra session's own thread")
      expect(getConversationTable().get('C1', '5.000009')).toBeUndefined()
    } finally { registry.deleteThread(HOST) }
  })

  test("a thread a hydra session now lives in is let go by a session listening to it, at its next message; a specialist's binding is kept", async () => {
    const told: [string, string][] = []
    const realSend = gateway.send
    ;(gateway as any).send = async (c: string, text: string) => { told.push([c, text]); return 'id' }
    stopConversationTable(); startConversationTable()
    try {
      session('sw-listener', MINE)
      await bindConversation({ threadId: MINE }, 'slack:C9:1793732224.093062')
      await bindConversation(food, 'slack:C1:5.000003')
      for (const t of ['C9:1793732224.093062', 'C1:5.000003']) registry.setThread(t, 'sw-host')
      getConversationTable().handle({ channel: 'C9', ts: '1793732224.093063', threadTs: '1793732224.093062', user: 'UANYONE', text: 'for the host' } as any)
      getConversationTable().handle({ channel: 'C1', ts: '5.000004', threadTs: '5.000003', user: 'UANYONE', text: 'for food' } as any)
      await getConversationTable().flush()
      expect(getConversationTable().get('C9', '1793732224.093062')).toBeUndefined()
      expect(getConversationTable().get('C1', '5.000003')?.specialist).toBe(FOOD)
      await Bun.sleep(5)
      expect(told.filter(([c, t]) => c === MINE && t.includes("is now a hydra session's own thread") && t.includes('(1 owed dropped)'))).toHaveLength(1)
    } finally {
      (gateway as any).send = realSend; stopConversationTable()
      for (const t of ['C9:1793732224.093062', 'C1:5.000003']) registry.deleteThread(t)
    }
  })

  test("a session never binds a DM or a channel's top level", async () => {
    await expect(bindConversation({ threadId: MINE }, 'slack:D0OP')).rejects.toThrow('only a thread can be bound by hand')
    await expect(bindConversation({ threadId: MINE }, 'slack:C9')).rejects.toThrow('only a thread can be bound by hand')
  })

  test('a specialist takes a thread a session only listens to, where it listens, and the session is told', async () => {
    const told: [string, string][] = []
    const realSend = gateway.send
    ;(gateway as any).send = async (c: string, text: string) => { told.push([c, text]); return 'id' }
    try {
      await bindConversation({ threadId: MINE }, 'slack:C1:5.000001')
      expect(await bindConversation(food, 'slack:C1:5.000001')).toStartWith(`slack:C1:5.000001 is bound to ${FOOD}`)
      expect(getConversationTable().get('C1', '5.000001')?.specialist).toBe(FOOD)
      await expect(bindConversation({ threadId: MINE }, 'slack:C1:5.000001')).rejects.toThrow(`is bound to ${FOOD}`)
      await Bun.sleep(5)
      expect(told.some(([c, t]) => c === MINE && t.includes(`${FOOD} took it`))).toBe(true)
    } finally { (gateway as any).send = realSend }
  })

  test('the operator can bind a thread to a session; hydra conversations shows the session by name', async () => {
    session('sw-named', MINE)
    expect(await operatorBind('slack:C9:8.000001', `thread:${MINE}`)).toStartWith(`slack:C9:8.000001 → ${MINE}; `)
    expect(formatConversations().find(l => l.startsWith('slack:C9:8.000001'))).toContain(`→ sw-named (its thread ${MINE})`)
  })

  describe('a session thread keeps its bound conversations while no session is in it', () => {
    const woken: { apps?: string[]; why?: string }[] = []
    const realWake = slackRuntimeDeps.wake
    beforeEach(() => { woken.length = 0; slackRuntimeDeps.wake = (apps, why) => { woken.push({ apps, why }) }; stopConversationTable(); startConversationTable() })
    afterEach(() => { slackRuntimeDeps.wake = realWake; jest.useRealTimers(); stopConversationTable() })
    const told = (): [string, string][] => { const out: [string, string][] = []; (gateway as any).send = async (c: string, text: string) => { out.push([c, text]); return 'id' }; return out }

    test('a session that ends without being killed (a crash), then resumed after what used to be the grace: still bound, nothing said, and the owed messages are delivered at once', async () => {
      const realSend = gateway.send
      try {
        const out = told()
        jest.useFakeTimers()
        session('sw-first', MINE)
        await bindConversation({ threadId: MINE }, 'slack:C9:6.000001')
        getConversationTable().handle({ channel: 'C9', ts: '6.000002', threadTs: '6.000001', user: 'UANYONE', text: 'while you were gone' } as any)
        ;(registry.get('sw-first') as any).deadAt = 1
        emit('session:death', { sessionId: 'sw-first', threadId: MINE, wasOwner: true, tmuxName: 'sw-first' })
        jest.advanceTimersByTime(61_000)                                     // past the 60 s an empty thread used to be given
        jest.advanceTimersByTime(7 * 86_400_000 - 62_000)                    // and the whole idle week but one minute
        expect(getConversationTable().get('C9', '6.000001')?.specialist).toBe(MINE)
        expect(out.filter(([, t]) => t.includes('stopped listening'))).toEqual([])
        expect(woken).toEqual([])                                            // no session in the thread: nothing to deliver yet
        session('sw-resumed', MINE)
        emit('session:bridge-registered', { sessionId: 'sw-resumed', threadId: MINE })
        expect(woken).toEqual([{ apps: ['default'], why: 'a session registered in the thread' }])
      } finally { (gateway as any).send = realSend }
    })

    test("a kill unbinds its thread's conversations at once, says so once in the thread, and keeps nothing owed; another thread's are untouched", async () => {
      const realSend = gateway.send
      try {
        const out = told()
        await bindConversation({ threadId: MINE }, 'slack:C9:12.000001')
        await bindConversation({ threadId: MINE }, 'slack:C9:13.000001')
        await bindConversation({ threadId: OTHER }, 'slack:C9:14.000001')
        getConversationTable().handle({ channel: 'C9', ts: '12.000002', threadTs: '12.000001', user: 'UANYONE', text: 'owed' } as any)
        await getConversationTable().flush()
        expect(getConversationTable().get('C9', '12.000001')?.owed).toHaveLength(1)
        emit('session:death', { sessionId: 'killed', threadId: MINE, wasOwner: true, tmuxName: 'killed', deliberate: true })
        await new Promise(r => setTimeout(r, 20))
        expect(getConversationTable().get('C9', '12.000001')).toBeUndefined()
        expect(getConversationTable().get('C9', '13.000001')).toBeUndefined()
        expect(getConversationTable().get('C9', '14.000001')?.specialist).toBe(OTHER)
        expect(readEvents(STATE_DIR, { by: 'hydra' }).filter(e => e.kind === 'unbind' && e.conversation === 'slack:C9:12.000001').map(e => e.kind === 'unbind' && [e.from, e.reason])).toContainEqual([MINE, 'killed'])
        const said = out.filter(([c]) => c === MINE).map(([, t]) => t)
        expect(said).toHaveLength(1)                                           // one notice, not one per conversation, and not a second for the owed drop
        expect(said[0]).toContain('This session was killed')
        expect(said[0]).toContain('Bind again with `bind_conversation` to resume')
        expect(said[0]).toContain('(1 owed dropped)')
        expect(woken).toEqual([])
        session('sw-resumed', MINE)
        emit('session:bridge-registered', { sessionId: 'sw-resumed', threadId: MINE })
        expect(woken).toEqual([])                                              // nothing was kept to deliver
      } finally { (gateway as any).send = realSend }
    })

    test('a handoff successor, a respawn and a reconnect all register a bridge in the thread, and each delivers only what is owed there', async () => {
      await bindConversation({ threadId: MINE }, 'slack:C9:7.000001')        // owes nothing
      emit('session:bridge-registered', { sessionId: 'sw-successor', threadId: MINE })
      expect(woken).toEqual([])                                              // no owed message, no pass
      getConversationTable().handle({ channel: 'C9', ts: '7.000002', threadTs: '7.000001', user: 'UANYONE', text: 'held' } as any)
      await getConversationTable().flush()                                        // no session is in the thread: the delivery fails and stays owed
      expect(getConversationTable().get('C9', '7.000001')?.owed).toEqual(['7.000002'])
      expect(transport.messageQueues.get('main') ?? []).toEqual([])          // owed to the thread's owner, never sent to main
      emit('session:bridge-registered', { sessionId: 'sw-successor', threadId: OTHER })   // another thread's session
      expect(woken).toEqual([])
      emit('session:bridge-registered', { sessionId: 'sw-successor', threadId: MINE })
      expect(woken).toEqual([{ apps: ['default'], why: 'a session registered in the thread' }])
    })

    test('a session thread the platform says is deleted lets its conversations go, at its session\'s death; one it cannot confirm, or another thread, keeps its own', async () => {
      const real = gateway.threadExists
      const logged: string[] = []
      const realWrite = process.stderr.write
      process.stderr.write = ((c: any) => { logged.push(String(c)); return true }) as any
      try {
        await bindConversation({ threadId: MINE }, 'slack:C9:8.000001')
        await bindConversation({ threadId: OTHER }, 'slack:C9:9.000001')
        ;(gateway as any).threadExists = async (t: string) => t !== MINE
        emit('session:death', { sessionId: 'gone-a', threadId: OTHER, wasOwner: true, tmuxName: 'gone-a' })
        await new Promise(r => setTimeout(r, 10))
        expect(getConversationTable().get('C9', '9.000001')?.specialist).toBe(OTHER)      // exists: kept
        emit('session:death', { sessionId: 'gone-b', threadId: MINE, wasOwner: true, tmuxName: 'gone-b' })
        await new Promise(r => setTimeout(r, 10))
        expect(getConversationTable().get('C9', '8.000001')).toBeUndefined()
        expect(logged.join('')).toContain(`unbound slack:C9:8.000001: its session thread ${MINE} was deleted`)   // said, though nothing was owed
        expect(readEvents(STATE_DIR, { by: 'hydra' }).filter(e => e.kind === 'unbind' && e.conversation === 'slack:C9:8.000001').map(e => e.kind === 'unbind' && [e.from, e.reason])).toContainEqual([MINE, 'thread-gone'])
        ;(gateway as any).threadExists = async () => { throw new Error('platform unreachable') }
        emit('session:death', { sessionId: 'gone-c', threadId: OTHER, wasOwner: true, tmuxName: 'gone-c' })
        await new Promise(r => setTimeout(r, 10))
        expect(getConversationTable().get('C9', '9.000001')?.specialist).toBe(OTHER)      // unconfirmed: kept
      } finally { (gateway as any).threadExists = real; process.stderr.write = realWrite }
    })

    test('a thread destroyed with no session in it lets its conversations go at once, and another thread keeps its own', async () => {
      const real = gateway.threadExists
      try {
        await bindConversation({ threadId: MINE }, 'slack:C9:12.000001')
        await bindConversation({ threadId: OTHER }, 'slack:C9:13.000001')
        ;(gateway as any).threadExists = async (t: string) => t !== MINE
        emit('thread:destroyed', { threadId: MINE })
        await new Promise(r => setTimeout(r, 10))
        expect(getConversationTable().get('C9', '12.000001')).toBeUndefined()
        expect(getConversationTable().get('C9', '13.000001')?.specialist).toBe(OTHER)
      } finally { (gateway as any).threadExists = real }
    })

    test('a thread deleted while the daemon was down is found at start, not an hour later', async () => {
      const real = gateway.threadExists
      try {
        getConversationTable().bind('C9', '11.000001', MINE, 'tool')
        ;(gateway as any).threadExists = async () => false
        stopConversationTable(); startConversationTable()
        await new Promise(r => setTimeout(r, 10))
        expect(getConversationTable().get('C9', '11.000001')).toBeUndefined()
      } finally { (gateway as any).threadExists = real }
    })

    test('unbind ends it while no session is in the thread', async () => {
      session('sw-binder', MINE)
      await bindConversation({ threadId: MINE }, 'slack:C9:10.000001')
      expect(unbindConversation({ threadId: MINE }, 'slack:C9:10.000001')).toContain('is unbound')
      expect(getConversationTable().get('C9', '10.000001')).toBeUndefined()
    })
  })

  test('a reload that connects or disconnects Slack re-pushes a session its tools; one that changes nothing pushes nothing', () => {
    session('sw-pushed', MINE)
    advertiseTools('sw-pushed')                                            // its bridge was sent its list, as at registration
    const pushed: { id: string; tools: string[] }[] = []
    const real = transport.sendOrQueue
    ;(transport as any).sendOrQueue = (id: string, m: any) => { if (m.type === 'tools_update') pushed.push({ id, tools: m.tools.map((t: any) => t.name) }) }
    try {
      configure()
      expect(pushed.filter(p => p.id === 'sw-pushed')).toEqual([])
      configure(TOML.replace(/\[slack\.apps\.default\][^[]*/, ''))
      expect(pushed.find(p => p.id === 'sw-pushed')?.tools).not.toContain('bind_conversation')
      pushed.length = 0
      configure()
      expect(pushed.find(p => p.id === 'sw-pushed')?.tools).toContain('bind_conversation')
    } finally { (transport as any).sendOrQueue = real }
  })

  test('a session with no thread has nothing to bind to; a specialist still binds to the specialist', async () => {
    await expect(bindConversation({}, 'slack:C1:1.000001')).rejects.toThrow('no thread to bind')
    expect(await bindConversation(food, 'slack:C1:2.000001')).toStartWith(`slack:C1:2.000001 is bound to ${FOOD}`)
  })

  test('delivery targets the thread; the session it is bound to answers there, and no other session does', async () => {
    expect(targetFor(MINE, 'slack:C9:3.000001')).toEqual({ to: MINE })
    session('sw-mine', MINE)
    session('sw-other', OTHER)
    await bindConversation({ threadId: MINE }, 'slack:C9:3.000001')
    fakePost()
    await expect(replyInConversation('sw-other', 'slack:C9:3.000001', 'me too')).rejects.toThrow(`is bound to ${MINE}, not ${OTHER}`)
    expect(await replyInConversation('sw-mine', 'slack:C9:3.000001', 'on it')).toBe('posted 1 message to slack:C9:3.000001; its link: https://x.slack.com/archives/C9/p1000001?thread_ts=3.000001')
    expect(posts).toEqual(['C9|3.000001|on it'])
  })
})

describe('bind_conversation / unbind_conversation', () => {
  test('a specialist binds a conversation where it listens, and lets go of it', async () => {
    expect(await bindConversation(food, 'slack:C1:1793732224.093059')).toStartWith(`slack:C1:1793732224.093059 is bound to ${FOOD}`)
    expect(getConversationTable().get('C1', '1793732224.093059')).toMatchObject({ specialist: FOOD, mentionedBy: 'tool' })
    expect(formatConversations()[0]).toContain(`slack:C1:1793732224.093059 (slack:C1) → ${FOOD}`)
    expect(unbindConversation(food, 'slack:C1:1793732224.093059')).toBe('slack:C1:1793732224.093059 is unbound')
    expect(unbindConversation(food, 'slack:C1:1793732224.093059')).toContain('was not bound')
  })

  test("another session, a place it doesn't hear, another specialist's conversation, a malformed id, and a full table are all refused", async () => {
    await expect(bindConversation(stranger, 'slack:C1:1.000001')).rejects.toThrow('no thread to bind')   // its thread id is no session thread
    await expect(bindConversation(undefined, 'slack:C1:1.000001')).rejects.toThrow('no thread to bind')
    await expect(bindConversation(food, 'slack:C2:1.000001')).rejects.toThrow(`${FOOD} doesn't answer slack:C2`)
    await expect(bindConversation(food, 'C1:yesterday')).rejects.toThrow('conversation must look like')
    getConversationTable().bind('C1', '9.000001', OPS)
    await expect(bindConversation(food, 'slack:C1:9.000001')).rejects.toThrow(`is bound to ${OPS}; only the operator moves it`)
    for (const ts of ['1.000001', '2.000001']) await bindConversation(food, `slack:C1:${ts}`)
    await expect(bindConversation(food, 'slack:C1:4.000001')).rejects.toThrow('conversation table is full')
    expect(() => unbindConversation({ threadId: OPS_THREAD }, 'slack:C1:1.000001')).toThrow(`is bound to ${FOOD}, not ${OPS}`)
  })

  test("a rule there doesn't count: it takes chosen people's messages, not the place", async () => {
    configure(`${TOML}[[rules]]\nplace = "slack:C2"\nperson = "person:olive"\ntarget = "specialist:${FOOD}"\n`)
    await expect(bindConversation(food, 'slack:C2:1.000001')).rejects.toThrow(`${FOOD} doesn't answer slack:C2`)
  })

  test("a DM or a place's top level is never bound by hand: the operator's DM stays main's", async () => {
    configure(alsoHeard(TOML, FOOD, 'slack:app-dm:*'))
    getConversationTable().bind('D0OP', '0.000000', 'main')
    await expect(bindConversation(food, 'slack:D0OP')).rejects.toThrow('only a thread can be bound by hand')
    await expect(bindConversation(food, 'slack:C1')).rejects.toThrow('only a thread can be bound by hand')
    expect(getConversationTable().get('D0OP', '0.000000')!.specialist).toBe('main')
  })

  test('a specialist holds at most TOOL_BIND_MAX conversations it bound itself', async () => {
    configure(TOML, { maxConversations: 50 })
    for (let i = 1; i <= 10; i++) await bindConversation(food, `slack:C1:${i}.000001`)
    await expect(bindConversation(food, 'slack:C1:11.000001')).rejects.toThrow(`${FOOD} already holds 10 conversations it opened itself`)
    expect(await bindConversation(food, 'slack:C1:3.000001')).toContain('is bound to') // one it holds already is fine
  })

  test('binding threads routing opened to it counts toward TOOL_BIND_MAX: hand-binding cannot pin slots past it', async () => {
    configure(TOML, { maxConversations: 50 })
    for (let i = 1; i <= 11; i++) getConversationTable().watch('C1', `${i}.000001`, FOOD, 'UALICE')   // routing opened them, bound to it
    for (let i = 1; i <= 10; i++) await bindConversation(food, `slack:C1:${i}.000001`)
    await expect(bindConversation(food, 'slack:C1:11.000001')).rejects.toThrow(`${FOOD} already holds 10 conversations it opened itself`)
    expect(await bindConversation(food, 'slack:C1:3.000001')).toContain('is bound to') // one it holds already is fine
  })

  test("a conversation the operator moves counts for no session: the cap follows the latest binder", async () => {
    configure(TOML, { maxConversations: 50 })
    for (let i = 1; i <= 10; i++) await bindConversation(food, `slack:C1:${i}.000001`)
    getConversationTable().bind('C1', '1.000001', OPS, 'cli')                       // the operator moves one away, and back
    getConversationTable().bind('C1', '1.000001', FOOD, 'cli')
    expect(await bindConversation(food, 'slack:C1:11.000001')).toContain('is bound to')   // FOOD holds 9 of its own now
  })

  test('a rename through `renamed_from` keeps a specialist\'s hold on its conversations', async () => {
    getConversationTable().bind('C1', '7.000001', 'old-food')
    configure(TOML.replace(`[specialists.${FOOD}]`, `[specialists.${FOOD}]\nrenamed_from = ["old-food"]`))
    expect(await bindConversation(food, 'slack:C1:7.000001')).toContain(`is bound to ${FOOD}`)
    sessionIds.push('sw-rn')
    registry.set('sw-rn', { sessionId: 'sw-rn', tmuxName: 'sw-rn', threadId: FOOD_THREAD, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() } as any)
    getConversationTable().bind('C1', '8.000001', 'old-food')
    expect(((await executeTool('list_watches', {}, 'sw-rn')).content[0] as { text: string }).text).toContain('slack:C1:8.000001')
    expect(unbindConversation(food, 'slack:C1:8.000001')).toContain('is unbound')
  })

  test('conversation ids: a thread, or a DM', () => {
    expect(parseConversation('slack:C1:1.000001')).toEqual({ channel: 'C1', threadTs: '1.000001' })
    expect(parseConversation('slack:D0ABC')).toEqual({ channel: 'D0ABC', threadTs: '0.000000' })
    expect(parseConversation('slack:C1')).toEqual({ channel: 'C1', threadTs: '0.000000' }) // a messages = "all" place's top level
  })

  test("list_watches: a specialist's session sees the conversations bound to it, never another's", async () => {
    for (const [id, threadId] of [['sw-food', FOOD_THREAD], ['sw-ops', OPS_THREAD], ['sw-none', 'some-other-thread']] as const) {
      sessionIds.push(id)
      registry.set(id, { sessionId: id, tmuxName: id, threadId, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() } as any)
    }
    getConversationTable().watch('C1', '11.000001', FOOD)
    getConversationTable().watch('C2', '22.000001', OPS)
    const seen = async (id: string) => ((await executeTool('list_watches', {}, id)).content[0] as { text: string }).text
    expect(await seen('sw-food')).toContain('slack:C1:11.000001')
    expect(await seen('sw-food')).not.toContain('C2:')
    expect(await seen('sw-ops')).toContain('slack:C2:22.000001')
    expect(await seen('sw-ops')).not.toContain('C1:')
    expect(await seen('sw-none')).not.toContain('slack')
  })

  test('the bridge tools reach the same code', async () => {
    sessionIds.push('sw-tool')
    registry.set('sw-tool', { sessionId: 'sw-tool', tmuxName: 'sw-tool', threadId: FOOD_THREAD, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() } as any)
    const out = await executeTool('bind_conversation', { conversation: 'slack:C1:5.000001' }, 'sw-tool')
    expect((out.content[0] as { text: string }).text).toContain(`is bound to ${FOOD}`)
  })
})

describe('replies: posted only into the conversation they answer', () => {
  test("a specialist's reply goes into its own conversation's thread, as written", async () => {
    fakePost()
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '5.000001', FOOD)
    expect(await replyInConversation('r-food', 'slack:C1:5.000001', 'Void it from *Invoices* → ⋯')).toBe('posted 1 message to slack:C1:5.000001; its link: https://x.slack.com/archives/C1/p1000001?thread_ts=5.000001')
    expect(posts).toEqual(['C1|5.000001|Void it from *Invoices* → ⋯'])
  })

  test('a top-level conversation (a DM) is answered at its top level; main answers the operator\'s DM', async () => {
    fakePost()
    getConversationTable().bind('D0OP', '0.000000', 'main')
    expect(await replyInConversation('main', 'slack:D0OP', 'hi')).toContain('posted 1')
    expect(posts).toEqual(['D0OP|-|hi'])
  })

  test("never into another specialist's conversation, one not open, or for a session in no specialist", async () => {
    fakePost()
    session('r-food', FOOD_THREAD)
    session('r-none', 'some-other-thread')
    getConversationTable().bind('C2', '6.000001', OPS)
    await expect(replyInConversation('r-food', 'slack:C2:6.000001', 'x')).rejects.toThrow(`is bound to ${OPS}, not ${FOOD}: a reply goes only to a conversation bound to your specialist`)
    await expect(replyInConversation('r-food', 'slack:C1:7.000001', 'x')).rejects.toThrow('is not an open conversation')
    await expect(replyInConversation('r-none', 'slack:C2:6.000001', 'x')).rejects.toThrow(`is bound to ${OPS}: a reply goes only`)
    await expect(replyInConversation(undefined, 'slack:C2:6.000001', 'x')).rejects.toThrow('a reply goes only')
    expect(posts).toEqual([])
  })

  test("a specialist posts to its own home_place (a schedule's reply has no conversation): a new thread there, bound to it", async () => {
    fakePost()
    session('r-food', FOOD_THREAD)
    session('r-ops', OPS_THREAD)
    configure(TOML.replace(`workdir = "/w/food"`, `workdir = "/w/food"\nhome_place = "slack:#food-home"`), { names: { C7: 'food-home' } })
    expect(await replyInConversation('r-food', 'slack:#food-home', 'nightly summary')).toBe(`posted to ${FOOD}'s home_place (slack:#food-home); replies in its thread come back to ${FOOD}; its link: https://x.slack.com/archives/C7/p1000001`)
    expect(posts).toEqual(['C7|-|nightly summary'])
    expect(getConversationTable().get('C7', '1.000001')).toMatchObject({ specialist: FOOD })
    expect(await replyInConversation('r-food', 'slack:C7', 'by id too')).toContain('home_place')
    await expect(replyInConversation('r-ops', 'slack:#food-home', 'not mine')).rejects.toThrow('conversation must look like')
    await expect(replyInConversation('r-ops', 'slack:C7', 'not mine')).rejects.toThrow('is not an open conversation')
  })

  test("a home_place answer in several parts keeps the rest in the first part's thread", async () => {
    fakePost()
    session('r-food', FOOD_THREAD)
    configure(TOML.replace(`workdir = "/w/food"`, `workdir = "/w/food"\nhome_place = "slack:C7"`))
    await replyInConversation('r-food', 'slack:C7', 'para one\n\n'.repeat(800))
    expect(posts.map(p => p.split('|').slice(0, 2).join('|'))).toEqual(['C7|-', 'C7|1.000001', 'C7|1.000001'])
  })

  test("a part with no answer from Slack is reported as unknown (it may have posted), not as failed", async () => {
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '11.000001', FOOD)
    slackRuntimeDeps.post = async () => { throw new Error('A request error occurred: timeout of 30000ms exceeded') }
    await expect(replyInConversation('r-food', 'slack:C1:11.000001', 'hi')).rejects.toThrow("0 of 1 message(s) posted to slack:C1:11.000001; part 1's outcome is unknown (no answer from Slack: it may have posted)")
  })

  test('only a clean refusal counts as "did not post"; fatal_error, a 5xx or a dropped socket may have half succeeded: unknown', async () => {
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '13.000001', FOOD)
    const fate = async (msg: string) => {
      slackRuntimeDeps.post = async () => { throw new Error(msg) }
      return replyInConversation('r-food', 'slack:C1:13.000001', 'hi').then(() => 'posted', (e: Error) => e.message.includes('outcome is unknown') ? 'unknown' : e.message.includes('did not post') ? 'did not post' : e.message)
    }
    expect(await fate('An API error occurred: channel_not_found')).toBe('did not post')
    expect(await fate('An API error occurred: ratelimited')).toBe('did not post')
    expect(await fate('Slack is not connected; try again once it is')).toBe('did not post')
    expect(await fate('An API error occurred: fatal_error')).toBe('unknown')
    expect(await fate('An HTTP protocol error occurred: statusCode = 503')).toBe('unknown')
    expect(await fate('A request error occurred: socket hang up')).toBe('unknown')
  })

  test("a home_place reply's thread is bound as soon as its first part lands, even if a later part fails", async () => {
    session('r-food', FOOD_THREAD)
    configure(TOML.replace(`workdir = "/w/food"`, `workdir = "/w/food"\nhome_place = "slack:C7"`))
    let n = 0
    slackRuntimeDeps.post = async () => { if (++n === 2) throw new Error('An API error occurred: ratelimited'); return '300.000001' }
    await expect(replyInConversation('r-food', 'slack:C7', 'para one\n\n'.repeat(800))).rejects.toThrow('reply failed after 1 of 3')
    expect(getConversationTable().get('C7', '300.000001')).toMatchObject({ specialist: FOOD, mentionedBy: 'home' })
  })

  test("a home_place reply's files go into the thread its text opens", async () => {
    session('r-food', FOOD_THREAD)
    configure(TOML.replace(`workdir = "/w/food"`, `workdir = "/w/food"\nhome_place = "slack:C7"`))
    const dir = mkdtempSync(join(tmpdir(), 'slack-home-files-'))
    try {
      const pdf = join(dir, 'weekly.pdf')
      writeFileSync(pdf, '%PDF')
      slackRuntimeDeps.post = async () => '300.000001'
      let into = ''
      slackRuntimeDeps.upload = async (channel, thread, files) => { into = `${channel}|${thread}|${files.map(f => f.name)}`; return { shared: [{ name: 'weekly.pdf', id: 'F1' }], failed: [] } }
      expect(await replyInConversation('r-food', 'slack:C7', 'the weekly report', [pdf])).toBe(`posted to ${FOOD}'s home_place (slack:C7); replies in its thread come back to ${FOOD}; attached 1 file (weekly.pdf F1); its link: https://x.slack.com/archives/C7/p300000001`)
      expect(into).toBe('C7|300.000001|weekly.pdf')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test("a home_place thread the bot's own post already opened is still bound by hand, and counted: event order does not decide whether it is held", async () => {
    session('r-food', FOOD_THREAD)
    configure(TOML.replace(`workdir = "/w/food"`, `workdir = "/w/food"\nhome_place = "slack:C7"`), { maxConversations: 50 })
    slackRuntimeDeps.post = async () => { getConversationTable().watch('C7', '300.000001', FOOD, undefined, undefined, 'ambient'); return '300.000001' }   // the post's own event wins the race
    await replyInConversation('r-food', 'slack:C7', 'hello')
    const e = getConversationTable().get('C7', '300.000001')!
    expect(e).toMatchObject({ specialist: FOOD, boundBy: 'home' })
    expect(heldBySession(e)).toBe(true)
    // ...and not past the cap: ten held already, so the raced thread stays routing's (evictable), as an unraced one is refused.
    for (let i = 1; i < TOOL_BIND_MAX; i++) getConversationTable().bind('C1', `${i}.000001`, FOOD, 'tool')
    slackRuntimeDeps.post = async () => { getConversationTable().watch('C7', '301.000001', FOOD, undefined, undefined, 'ambient'); return '301.000001' }
    await replyInConversation('r-food', 'slack:C7', 'again')
    expect(getConversationTable().get('C7', '301.000001')!.boundBy).toBeUndefined()
  })

  test('a conversation moved away mid-reply gets no more of it', async () => {
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '12.000001', FOOD)
    posts.length = 0
    slackRuntimeDeps.post = async (c, t, text) => { posts.push(text.slice(0, 8)); getConversationTable().bind('C1', '12.000001', OPS); return '1.000001' }
    await expect(replyInConversation('r-food', 'slack:C1:12.000001', 'para one\n\n'.repeat(800))).rejects.toThrow('stopped after 1 of 3 message(s) to slack:C1:12.000001: it is no longer yours to answer')
    expect(posts).toHaveLength(1)
  })

  test('home_place threads count against what a specialist may open itself; past that the post goes, unbound, and the operator hears why', async () => {
    session('r-food', FOOD_THREAD)
    configure(TOML.replace(`workdir = "/w/food"`, `workdir = "/w/food"\nhome_place = "slack:C7"`), { maxConversations: 50 })
    let n = 0
    slackRuntimeDeps.post = async () => `${100 + ++n}.000001`
    const posted: string[] = []
    const realSend = gateway.send
    ;(gateway as any).send = async (_c: string, text: string) => { posted.push(text); return 'id' }
    try {
      for (let i = 0; i < 10; i++) expect(await replyInConversation('r-food', 'slack:C7', `report ${i}`)).toContain('replies in its thread come back')
      expect(await replyInConversation('r-food', 'slack:C7', 'one too many')).toContain(`its thread is not bound to ${FOOD}: ${FOOD} already holds 10 conversations it opened itself`)
      await Bun.sleep(5)
      expect(posted.some(p => p.includes("post to its home_place opened no conversation"))).toBe(true)
      await expect(bindConversation(food, 'slack:C1:99.000001')).rejects.toThrow('already holds 10 conversations it opened itself')
    } finally { (gateway as any).send = realSend }
  })

  test("a post whose thread turns out to be a hydra session's own is left unbound, and says why", async () => {
    session('r-food', FOOD_THREAD)
    session('sw-host', 'C7:300.000001')
    registry.setThread('C7:300.000001', 'sw-host')
    configure(TOML.replace(`workdir = "/w/food"`, `workdir = "/w/food"\nhome_place = "slack:C7"`), { maxConversations: 50 })
    slackRuntimeDeps.post = async () => '300.000001'
    const realSend = gateway.send
    ;(gateway as any).send = async () => 'id'
    try {
      expect(await replyInConversation('r-food', 'slack:C7', 'report')).toContain(`its thread is not bound to ${FOOD}: it is a hydra session's own thread`)
      expect(getConversationTable().get('C7', '300.000001')).toBeUndefined()
    } finally { (gateway as any).send = realSend; registry.deleteThread('C7:300.000001') }
  })

  test('a rename through `renamed_from` keeps the right to answer', async () => {
    fakePost()
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '8.000001', 'old-food')
    configure(TOML.replace(`[specialists.${FOOD}]`, `[specialists.${FOOD}]\nrenamed_from = ["old-food"]`))
    expect(await replyInConversation('r-food', 'slack:C1:8.000001', 'still mine')).toContain('posted 1')
  })

  test('long text is split under Slack\'s limit; a failure says how far it got; empty text is refused', async () => {
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '9.000001', FOOD)
    fakePost()
    expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'para one\n\n'.repeat(800))).toBe('posted 3 messages to slack:C1:9.000001; its link: https://x.slack.com/archives/C1/p1000001?thread_ts=9.000001')
    expect(posts.every(p => p.length < 4000)).toBe(true)
    fakePost(2)
    await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'para one\n\n'.repeat(800))).rejects.toThrow('reply failed after 1 of 3 message(s) posted to slack:C1:9.000001: ratelimited. Part 2 did not post; send from there.')
    await expect(replyInConversation('r-food', 'slack:C1:9.000001', '  ')).rejects.toThrow('the text is empty')
  })

  test('files go after the text, into the same thread; a failed file says why and the text stands', async () => {
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '9.000001', FOOD)
    const dir = mkdtempSync(join(tmpdir(), 'slack-reply-files-'))
    const pdf = join(dir, 'report.pdf'), png = join(dir, 'chart.png')
    writeFileSync(pdf, '%PDF-1.4'); writeFileSync(png, 'png')
    try {
      fakePost()
      const order: string[] = []
      const realPostNow = slackRuntimeDeps.post
      slackRuntimeDeps.post = async (...a) => { order.push('text'); return realPostNow(...a) }
      slackRuntimeDeps.upload = async (channel, thread, files) => { order.push(`files ${channel}|${thread}|${files.map(f => f.name).join(',')}`); return { shared: [{ name: 'report.pdf', id: 'F1' }], failed: [{ name: 'chart.png', why: 'An API error occurred: missing_scope (the app needs the files:write bot scope)', unknown: false }] } }
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'see files', [pdf, png])).toBe('posted 1 message to slack:C1:9.000001; attached 1 file (report.pdf F1); chart.png did not attach: An API error occurred: missing_scope (the app needs the files:write bot scope); its link: https://x.slack.com/archives/C1/p1000001?thread_ts=9.000001')
      expect(order).toEqual(['text', 'files C1|9.000001|report.pdf,chart.png'])
      // Slack down for the files: the text still stands, and the result says so in one line.
      slackRuntimeDeps.upload = async () => { throw new Error('Slack is not connected\nretry later') }
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'again', [pdf])).toBe('posted 1 message to slack:C1:9.000001; report.pdf did not attach: Slack is not connected retry later; its link: https://x.slack.com/archives/C1/p2000001?thread_ts=9.000001')
      // Checked before anything posts: too many, a relative path, a folder, a missing file, hydra's own state.
      posts.length = 0
      await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', Array(11).fill(pdf))).rejects.toThrow('nothing was posted: max 10 attachments per message')
      await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', ['report.pdf'])).rejects.toThrow('nothing was posted: report.pdf is not an absolute path')
      await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', [dir])).rejects.toThrow('is not a file')
      await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', [join(dir, 'gone.pdf')])).rejects.toThrow('nothing was posted: ENOENT')
      const state = join(STATE_DIR, 'reply-files-state.json')
      writeFileSync(state, '{}')
      await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', [state])).rejects.toThrow('refusing to send channel state')
      expect(posts).toEqual([])
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(join(STATE_DIR, 'reply-files-state.json'), { force: true }) }
  })

  test('a conversation that stops being yours between the text and the files gets the text only', async () => {
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '14.000001', FOOD)
    const dir = mkdtempSync(join(tmpdir(), 'slack-reply-files-'))
    try {
      const pdf = join(dir, 'report.pdf')
      writeFileSync(pdf, '%PDF')
      slackRuntimeDeps.post = async () => { getConversationTable().bind('C1', '14.000001', OPS); return '1.000001' }
      let uploaded = false
      slackRuntimeDeps.upload = async () => { uploaded = true; return { shared: [{ name: 'report.pdf' }], failed: [] } }
      expect(await replyInConversation('r-food', 'slack:C1:14.000001', 'here', [pdf])).toBe('posted 1 message to slack:C1:14.000001; report.pdf did not attach: it is no longer yours to answer; its link: https://x.slack.com/archives/C1/p1000001?thread_ts=14.000001')
      expect(uploaded).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('whose the conversation is is said before anything about the files', async () => {
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C2', '15.000001', OPS)
    await expect(replyInConversation('r-food', 'slack:C2:15.000001', 'x', ['not-absolute.pdf'])).rejects.toThrow(`is bound to ${OPS}, not ${FOOD}`)
  })

  test('the reply tool routes a slack: chat_id here, without Discord\'s allowlist', async () => {
    fakePost()
    session('r-tool', FOOD_THREAD)
    getConversationTable().bind('C1', '10.000001', FOOD)
    const out = await executeTool('reply', { chat_id: 'slack:C1:10.000001', text: 'done' }, 'r-tool')
    expect((out.content[0] as { text: string }).text).toBe('posted 1 message to slack:C1:10.000001; its link: https://x.slack.com/archives/C1/p1000001?thread_ts=10.000001')
    expect(posts).toEqual(['C1|10.000001|done'])
  })
})

describe('sessions = "per-conversation"', () => {
  test('first come, first served: a newer conversation waits behind older waiters, and a freed place wakes them', async () => {
    configure(TOML.replace(`reachable_by = ["role:anyone"]\n`, `reachable_by = ["role:anyone"]\nsessions = "per-conversation"\nmax_sessions = 1\n`))
    const w = getConversationTable()
    w.bind('C1', '1.000001', FOOD)
    const old = w.get('C1', '1.000001')!
    old.owed = ['1.000001']; old.waitingSince = Date.now() - 60_000
    w.handle({ channel: 'C1', ts: `${Math.floor(Date.now() / 1000)}.000002`, user: 'UA', text: '<@UBOT> newer' })
    await w.flush()
    const newer = w.list().find(e => e.threadTs !== '1.000001')!
    expect(newer.waitingSince).toBeDefined() // behind the older waiter, never spawned
    expect(w.owedHints()[0]).toMatchObject({ threadTs: '1.000001' }) // the oldest is refetched first
    let woke = 0
    const realWake = slackRuntimeDeps.wake
    slackRuntimeDeps.wake = () => { woke++ }
    startConversationTable()
    try {
      emit('session:death', { sessionId: 'x', threadId: 't', wasOwner: true, tmuxName: `${FOOD}_c1-9-000001` })
      emit('session:death', { sessionId: 'y', threadId: 't', wasOwner: true, tmuxName: 'someone-else' })
      expect(woke).toBe(1)
      emit('session:marked-dead', { sessionId: 'z', tmuxName: `${FOOD}_c1-8-000001` }) // a crash the health poll found
      expect(woke).toBe(2)
    } finally { stopConversationTable(); slackRuntimeDeps.wake = realWake }
  })

  test("first come, first served only when places are short: with a place to spare, a newer conversation doesn't wait", async () => {
    configure(TOML.replace(`reachable_by = ["role:anyone"]\n`, `reachable_by = ["role:anyone"]\nsessions = "per-conversation"\nmax_sessions = 3\n`))
    const w = getConversationTable()
    w.bind('C1', '1.000001', FOOD)
    const old = w.get('C1', '1.000001')!
    old.owed = ['1.000001']; old.waitingSince = Date.now() - 60_000 // waiting for its refetch, though places are free
    w.handle({ channel: 'C1', ts: `${Math.floor(Date.now() / 1000)}.000003`, user: 'UA', text: '<@UBOT> newer' })
    await w.flush()
    const newer = w.list().find(e => e.threadTs !== '1.000001')!
    expect(newer.waitingSince).toBeUndefined() // 3 places, 1 waiter ahead: it went on to its own session
  })

  test('a conversation session acts for its specialist: the tools, its home_place, but replies only into its own conversation', async () => {
    configure(TOML.replace(`reachable_by = ["role:anyone"]\n`, `reachable_by = ["role:anyone"]\nsessions = "per-conversation"\nhome_place = "slack:C7"\n`))
    fakePost()
    const conv = { threadId: 'conv-thread', tmuxName: `${FOOD}_c1-4-000001` }
    expect(isSpecialistOccupant(conv)).toBe(true)
    sessionIds.push('pc-own')
    registry.set('pc-own', { sessionId: 'pc-own', ...conv, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() } as any)
    getConversationTable().bind('C1', '4.000001', FOOD)
    getConversationTable().bind('C1', '5.000001', FOOD)
    expect(await replyInConversation('pc-own', 'slack:C7', 'scheduled report')).toContain(`posted to ${FOOD}'s home_place`)
    expect(await replyInConversation('pc-own', 'slack:C1:4.000001', 'mine')).toContain('posted 1')
    await expect(replyInConversation('pc-own', 'slack:C1:5.000001', 'a sibling\'s')).rejects.toThrow("and from a conversation's own session only to that conversation")
  })

  const PER = TOML.replace(`reachable_by = ["role:anyone"]\n`, `reachable_by = ["role:anyone"]\nsessions = "per-conversation"\nmax_sessions = 2\n`)
  const live = (name: string) => {
    const id = `pc-${name}`
    sessionIds.push(id)
    registry.set(id, { sessionId: id, tmuxName: name, threadId: `t-${name}`, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() - 600_000,
      adapter: fakeAdapter({ isAlive: () => true, usage: () => null }) } as any)
  }

  test('a shared specialist is one target; a per-conversation one names the conversation (targets.ts counts max)', () => {
    expect(targetFor(OPS, 'slack:C2:1.000001')).toEqual({ to: OPS })
    configure(PER)
    expect(targetFor(FOOD, 'slack:C1:1.000001')).toEqual({ perConversation: FOOD, conversation: 'slack:C1:1.000001' })
    expect(targetFor(FOOD, undefined)).toEqual({ to: FOOD }) // nothing to give its own session to
  })

  test("a conversation's own session answers its conversation, and no other; a renamed one still does", async () => {
    configure(PER.replace(`[specialists.${FOOD}]`, `[specialists.${FOOD}]\nrenamed_from = ["old-food"]`))
    fakePost()
    getConversationTable().bind('C1', '4.000001', FOOD)
    getConversationTable().bind('C1', '5.000001', FOOD)
    live(`${FOOD}_c1-4-000001`)
    live('old-food_c1-5-000001')
    expect(await replyInConversation(`pc-${FOOD}_c1-4-000001`, 'slack:C1:4.000001', 'yours')).toContain('posted 1')
    await expect(replyInConversation(`pc-${FOOD}_c1-4-000001`, 'slack:C1:5.000001', 'not yours')).rejects.toThrow('a reply goes only')
    expect(await replyInConversation('pc-old-food_c1-5-000001', 'slack:C1:5.000001', 'still mine')).toContain('posted 1')
    expect(posts).toEqual(['C1|4.000001|yours', 'C1|5.000001|still mine'])
  })
})

describe('the operator: hydra conversations and hydra route', () => {
  test('conversations bind, list, unbind; bind moves one from any specialist to any other', async () => {
    getConversationTable().watch('C1', '9.000001', FOOD)
    expect(await handleCLIRequest(req('conversations', { action: 'bind', conversation: 'slack:C1:9.000001', to: `specialist:${OPS}` }))).toMatchObject({ ok: true, data: { bound: `slack:C1:9.000001 → ${OPS}` } })
    expect(getConversationTable().get('C1', '9.000001')!.specialist).toBe(OPS)
    const listed = await handleCLIRequest(req('conversations', { action: 'list' }))
    expect((listed.data as any).conversations).toEqual([expect.stringContaining(`slack:C1:9.000001 (slack:C1) → ${OPS} · idle 0h`)])
    expect((listed.data as any).health).toMatchObject({ places: [{ place: 'slack:C1', to: FOOD }, { place: 'slack:C2', to: OPS }], conversations: 1, owed: 0, oldestOwedAgeMin: null })
    expect(await handleCLIRequest(req('conversations', { action: 'bind', conversation: 'slack:C1:9.000001', to: 'specialist:nobody' }))).toMatchObject({ ok: false, error: 'no specialist "nobody" in hydra.toml (or a session\'s thread id)' })
    expect(await handleCLIRequest(req('conversations', { action: 'bind', conversation: 'slack:C1', to: `specialist:${OPS}` }))).toMatchObject({ ok: false, error: expect.stringContaining('names a channel, not a conversation') })
    expect(await handleCLIRequest(req('conversations', { action: 'unbind', conversation: 'slack:C1:9.000001' }))).toMatchObject({ ok: true })
    expect(await handleCLIRequest(req('conversations', { action: 'unbind', conversation: 'slack:C1:9.000001' }))).toMatchObject({ ok: true, data: { unbound: expect.stringContaining('was not bound') } })
    const health = await handleCLIRequest(req('health', {}))
    expect((health.data as any).slack).toMatchObject({ conversations: 0 })
  })

  test('hydra route prints every candidate and why the winner won, and binds nothing', async () => {
    configure(TOML.replace(`[specialists.${FOOD}]`, `[[rules]]\nplace = "slack:C2"\nperson = "role:owner"\ntarget = "specialist:${FOOD}"\n[specialists.${FOOD}]`))
    const r = await handleCLIRequest(req('route', { person: 'person:olive', place: 'slack:C2' }))
    expect(r).toMatchObject({ ok: true, data: { fate: 'deliver', to: FOOD } })
    expect((r.data as any).report).toContain(`→ rule specialist:${FOOD}: rules[0]: first rule that matches`)
    expect((r.data as any).report).toContain(`rule specialist:${OPS}: rules[2] matches, but an earlier rule won`)
    expect(await handleCLIRequest(req('route', { person: 'stranger', place: 'slack:C2' }))).toMatchObject({ ok: true, data: { fate: 'refused', to: OPS } })
    expect(await handleCLIRequest(req('route', { person: 'slack:UNEW', place: 'slack:C9' }))).toMatchObject({ ok: true, data: { fate: 'unrouted' } })
    expect(await handleCLIRequest(req('route', { person: 'nobody', place: 'slack:C2' }))).toMatchObject({ ok: false })
    expect(getConversationTable().list()).toEqual([])
  })

  test('refusals by sender, unrouted mentions, and drops by kind are counted', async () => {
    configure(TOML, { maxConversations: 1 })
    const before = slackConversationHealth()!
    const w = getConversationTable()
    expect(w.handle({ channel: 'C2', ts: '50.000001', user: 'USTRANGER', text: '<@UBOT> hi' })).toBe('refused')
    expect(w.handle({ channel: 'C9', ts: '50.000002', user: 'USTRANGER', text: '<@UBOT> hi' })).toBe('unrouted')
    w.handle({ channel: 'C1', ts: '51.000001', user: 'UOWNER', text: '<@UBOT> one' })
    w.handle({ channel: 'C1', ts: '52.000001', user: 'UOWNER', text: '<@UBOT> two' }) // the table holds one
    const after = slackConversationHealth()!
    expect(after.refused - before.refused).toBe(1)
    expect(after.refusedBy.USTRANGER - (before.refusedBy.USTRANGER ?? 0)).toBe(1)
    expect(after.unrouted - before.unrouted).toBe(1)
    expect(after.dropped['table-full']! - (before.dropped['table-full'] ?? 0)).toBe(1)
    w.close()
  })

  test('health lists owed messages older than two catch-up passes, with the threshold it used (#669)', async () => {
    configure(TOML)
    const w = getConversationTable()
    w.handle({ channel: 'C1', ts: '51.000001', user: 'UOWNER', text: '<@UBOT> one' })   // accepted, never delivered: it is owed, and from 1970
    const h = ((await handleCLIRequest(req('health', {}))).data as any).slack
    expect(h.owedLateAfterMin).toBe(20)
    expect(h.owedLate).toHaveLength(1)
    expect(h.owedLate[0]).toMatchObject({ count: 1, cause: expect.any(String) })
    w.close()
  })

  test('health flags a #name place no channel answers to, and omits the line without an app named default', async () => {
    configure(TOML.replace('place = "slack:C2"', 'place = "slack:#ops-room"'))
    expect(slackConversationHealth()!.places.find(p => p.to === OPS)!.note).toContain('no channel answers to this name')
    configure('')
    expect(slackConversationHealth()).toBeNull()
    expect(((await handleCLIRequest(req('health', {}))).data as any).slack).toBeUndefined()
    void current
  })
})

describe('main and alerts', () => {
  test("the operator's DM reaches main only while main is connected; otherwise it stays owed", async () => {
    const w = getConversationTable()
    w.handle({ channel: 'D0OP', ts: '71.000001', user: 'UOP', text: 'hi' })
    await w.flush()
    expect(w.get('D0OP', '0.000000')?.owed).toEqual(['71.000001'])
  })

  test("a drop is alerted in its specialist's thread", async () => {
    noteMainChannel('C0MAINCH')
    const posted: { channel: string; text: string }[] = []
    const realSend = gateway.send
    ;(gateway as any).send = async (channel: string, text: string) => { posted.push({ channel, text }); return 'id' }
    try {
      configure(TOML, { maxConversations: 1 })
      const w = getConversationTable()
      // ops, not food: the watcher is the daemon's one, and an earlier test began food's table-full episode
      w.handle({ channel: 'C2', ts: '80.000001', user: 'UOWNER', text: '<@UBOT> one' })
      w.handle({ channel: 'C2', ts: '81.000001', user: 'UOWNER', text: '<@UBOT> two' }) // table-full
      await Bun.sleep(10)
      expect(posted.some(p => p.channel === OPS_THREAD && p.text.includes('table-full'))).toBe(true)
      w.close()
    } finally { (gateway as any).send = realSend }
  })
})

describe('a live session is told, as input, what the connector says about its own bindings', () => {
  const MINE = '1552619225032425525'
  const heard: string[] = []
  const posted: [string, string][] = []
  const realSend = gateway.send
  beforeEach(() => {
    heard.length = 0; posted.length = 0
    ;(gateway as any).send = async (c: string, text: string) => { posted.push([c, text]); return 'id' }
  })
  beforeEach(() => { stopConversationTable(); startConversationTable() })
  afterEach(() => { (gateway as any).send = realSend; stopConversationTable(); for (const t of [MINE, OPS_THREAD]) registry.deleteThread(t) })
  /** A session in `threadId` whose input is recorded; `alive: false` is one that was killed. */
  const listening = (id: string, threadId: string, alive = true) => {
    sessionIds.push(id)
    registry.set(id, { sessionId: id, tmuxName: id, threadId, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() - 600_000, ...(alive ? {} : { deadAt: 1 }),
      adapter: fakeAdapter({ isAlive: () => alive, usage: () => null, deliver: async (_i: unknown, msg: { content?: string }) => { heard.push(String(msg.content)); return { status: 'accepted' } } }) } as any)
    registry.setThread(threadId, id)
  }
  const settle = () => new Promise(r => setTimeout(r, 20))
  const saidIn = (thread: string) => posted.filter(([c]) => c === thread).map(([, t]) => t)

  test('a specialist taking a thread the session listens to (bind_conversation): posted and delivered, once', async () => {
    listening('told-a', MINE)
    await bindConversation({ threadId: MINE }, 'slack:C1:5.000001')
    await bindConversation(food, 'slack:C1:5.000001')
    await settle()
    expect(heard).toEqual([expect.stringMatching(new RegExp(`^\\[system\\] ℹ️ slack:C1:5.000001 was bound to this session to listen; ${FOOD} took it`))])
    expect(saidIn(MINE)).toHaveLength(1)
  })

  test("a specialist taking it through another app: the session listening through its own app is told", async () => {
    listening('told-b', MINE)
    await bindConversation({ threadId: MINE }, 'slack:C9:6.000001')
    getConversationTable().watch('C9', '6.000001', FOOD, undefined, 'other')
    await settle()
    expect(heard).toHaveLength(1)
    expect(heard[0]).toStartWith('[system] ℹ️ ')
    expect(heard[0]).toContain(`${FOOD} now answers this thread through other`)
  })

  test('a tag of the bot in a thread the session listens to: the session is told the specialist took it', async () => {
    listening('told-c', MINE)
    await bindConversation({ threadId: MINE }, 'slack:C1:7.000001')
    getConversationTable().handle({ channel: 'C1', ts: '7.000002', threadTs: '7.000001', user: 'UOWNER', text: '<@UBOT> hello' } as any)
    await settle()
    expect(getConversationTable().get('C1', '7.000001')?.specialist).toBe(FOOD)
    expect(heard).toEqual([expect.stringContaining(`Someone tagged the bot in slack:C1:7.000001, so ${FOOD} took it`)])
  })

  test("Slack can no longer read the conversation: the session that held it is told what was lost and what to do", async () => {
    listening('told-d', MINE)
    await bindConversation({ threadId: MINE }, 'slack:C9:8.000001')
    getConversationTable().threadGone('C9', '8.000001', 'thread_not_found')
    await settle()
    expect(heard).toHaveLength(1)
    expect(heard[0]).toStartWith('[system] ⚠️ Let go of slack:C9:8.000001')
    expect(saidIn(MINE)).toHaveLength(1)
  })

  test('messages the session was owed and never got are dropped: the session that is in the thread is told, once', async () => {
    listening('told-g', MINE)
    await bindConversation({ threadId: MINE }, 'slack:C9:11.000001')
    getConversationTable().get('C9', '11.000001')!.owed = ['11.000002']      // from 1970: past what is worth chasing
    getConversationTable().sweep()
    await settle()
    expect(heard).toHaveLength(1)
    expect(heard[0]).toStartWith('[system] ⚠️ Dropped 1 Slack message in C9:11.000001 (expired')
  })

  test('a session that unbinds a conversation owing messages is not also told: its tool result says it', async () => {
    listening('told-h', MINE)
    await bindConversation({ threadId: MINE }, 'slack:C9:12.000001')
    getConversationTable().get('C9', '12.000001')!.owed = [`${Math.floor(Date.now() / 1000)}.000001`]
    expect(unbindConversation({ threadId: MINE }, 'slack:C9:12.000001')).toBe('slack:C9:12.000001 is unbound; 1 message it still owed were dropped')
    await settle()
    expect(heard).toEqual([])
  })

  test('a session killed (nothing can read it) gets the post only: no input, and the dead session is not revived', async () => {
    listening('told-e', MINE, false)
    getConversationTable().bind('C9', '9.000001', MINE, 'tool')
    emit('session:death', { sessionId: 'told-e', threadId: MINE, wasOwner: true, tmuxName: 'told-e', deliberate: true })
    await settle()
    expect(saidIn(MINE)).toEqual([expect.stringContaining('This session was killed')])
    expect(heard).toEqual([])
    expect(registry.get('told-e')?.deadAt).toBe(1)
  })

  test('a thread with no session in it (vacant) is posted to, and nothing is delivered', async () => {
    getConversationTable().bind('C9', '10.000001', MINE, 'tool')
    getConversationTable().threadGone('C9', '10.000001', 'thread_not_found')
    await settle()
    expect(saidIn(MINE)).toHaveLength(1)
    expect(heard).toEqual([])
  })

  test("a specialist's alert stays post-only: the connector's trouble is the operator's, not a binding the session holds", async () => {
    // a specialist no earlier test used: the watcher is the daemon's one, and an alert episode lasts an hour
    const LONE = 'lone-t', LONE_THREAD = 'lone-thread-1'
    configure(`${TOML}[specialists.${LONE}]\nworkdir = "/w/lone"\nreachable_by = ["role:owner"]\n[[rules]]\nplace = "slack:C3"\ntarget = "specialist:${LONE}"\n`, { maxConversations: 1 })
    setSpecialistThread(LONE, LONE_THREAD)
    listening('told-f', LONE_THREAD)
    const w = getConversationTable()
    w.handle({ channel: 'C3', ts: '90.000001', user: 'UOWNER', text: '<@UBOT> one' })
    w.handle({ channel: 'C3', ts: '91.000001', user: 'UOWNER', text: '<@UBOT> two' })
    await settle()
    expect(saidIn(LONE_THREAD).some(t => t.includes('table-full'))).toBe(true)
    expect(heard).toEqual([])
    registry.deleteThread(LONE_THREAD)
    w.close()
  })
})

const appOf = (toml: string) => defaultSlackApp(hydra(toml))!

describe('tokens', () => {
  test('a token is read only from a variable every session is kept from; any other name is refused, with which key and why', () => {
    const env = { SLOPBOT_SLACK_BOT_TOKEN: 'xoxb-1', SLOPBOT_SLACK_APP_TOKEN: 'xapp-1' }
    expect(slackTokens(appOf(TOML), env)).toEqual({ bot: 'xoxb-1', app: 'xapp-1' })
    const warned: string[] = []
    const leaky = appOf(TOML.replace('bot_token_env = "SLOPBOT_SLACK_BOT_TOKEN"', 'bot_token_env = "UNLISTED_BOT_TOKEN"'))
    expect(slackTokens(leaky, { ...env, UNLISTED_BOT_TOKEN: 'xoxb-leak' }, l => warned.push(l))).toEqual({ bot: undefined, app: 'xapp-1' })
    expect(warned[0]).toContain('refusing to read the token in UNLISTED_BOT_TOKEN, the `bot_token_env` of hydra (`[slack.apps.default]`)')
    expect(warned[0]).not.toContain('xoxb')
    // With a display_name the name leads, and the table to edit is still named once.
    const named: string[] = []
    const krust = appOf(TOML.replace('bot_token_env = "SLOPBOT_SLACK_BOT_TOKEN"', 'bot_token_env = "UNLISTED_BOT_TOKEN"\ndisplay_name = "Acme helper"'))
    slackTokens(krust, { ...env, UNLISTED_BOT_TOKEN: 'xoxb-leak' }, l => named.push(l))
    expect(named[0]).toContain('refusing to read the token in UNLISTED_BOT_TOKEN, the `bot_token_env` of Acme helper (`[slack.apps.default]`):')
  })
})

describe('tokens: any variable the config names', () => {
  test('a SLOPBOT_ name and a custom one are read once registered, and not before', () => {
    const toml = TOML.replace('"SLOPBOT_SLACK_BOT_TOKEN"', '"SLOPBOT_SLACK_SALES_BOT"').replace('"SLOPBOT_SLACK_APP_TOKEN"', '"ACME_SOCKET_TOKEN"')
    const env = { SLOPBOT_SLACK_SALES_BOT: 'xoxb-s', ACME_SOCKET_TOKEN: 'xapp-s' }
    const warned: string[] = []
    expect(slackTokens(appOf(toml), env, l => warned.push(l))).toEqual({ bot: undefined, app: undefined })
    expect(warned).toHaveLength(2)
    registerSpawnVars(tokenEnvNames(hydra(toml)), {})
    expect(slackTokens(appOf(toml), env)).toEqual({ bot: 'xoxb-s', app: 'xapp-s' })
  })
  test('a name sessions need, like PATH, is refused, saying which key and why (the loader rejects it first; this is the backstop)', () => {
    const warned: string[] = []
    const app = { ...appOf(TOML), botTokenEnv: 'PATH' }
    expect(registerSpawnVars(['PATH'], {}).refused).toEqual([{ name: 'PATH', reason: 'is a variable sessions need' }])
    expect(slackTokens(app, { PATH: '/bin' }, l => warned.push(l)).bot).toBeUndefined()
    expect(warned[0]).toContain('refusing to read the token in PATH, the `bot_token_env` of hydra (`[slack.apps.default]`): it is a variable sessions need')
  })
})

describe('tokens: the operator\'s user token', () => {
  test('read from HYDRA_SLACK_USER_TOKEN, a variable every session is kept from', () => {
    const toml = TOML.replace('socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"', 'socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"\noperator_token_env = "HYDRA_SLACK_USER_TOKEN"')
    const env = { SLOPBOT_SLACK_BOT_TOKEN: 'xoxb-1', SLOPBOT_SLACK_APP_TOKEN: 'xapp-1', HYDRA_SLACK_USER_TOKEN: 'xoxp-1' }
    expect(slackTokens(appOf(toml), env)).toEqual({ bot: 'xoxb-1', app: 'xapp-1', user: 'xoxp-1' })
    const warned: string[] = []
    expect(slackTokens(appOf(toml.replace('"HYDRA_SLACK_USER_TOKEN"', '"MY_USER_TOKEN"')), { ...env, MY_USER_TOKEN: 'xoxp-leak' }, l => warned.push(l)).user).toBeUndefined()
    expect(warned[0]).toContain('refusing to read the token in MY_USER_TOKEN, the `operator_token_env`')
  })
})

describe('bind_conversation asks Slack who can read the thread before it says "listening"', () => {
  const MINE = '1552619225032425525'
  const realRead = slackRuntimeDeps.readThread
  afterEach(() => { slackRuntimeDeps.readThread = realRead })
  const withUser = () => configure(TOML.replace('socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"', 'socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"\noperator_token_env = "HYDRA_SLACK_USER_TOKEN"'))

  test('the bot reads it: live', async () => {
    slackRuntimeDeps.readThread = async () => 'bot'
    expect(await bindConversation({ threadId: MINE }, 'slack:C9:1.000001')).toContain('live: the bot is in slack:C9')
    expect(getConversationTable().get('C9', '1.000001')!.via).toBeUndefined()
  })

  test('only the operator reads it: bound, marked, and listed so', async () => {
    withUser()
    slackRuntimeDeps.readThread = async () => 'user'
    expect(await bindConversation({ threadId: MINE }, 'slack:C9:1.000001')).toContain("live, read as the operator: the bot isn't in slack:C9")
    expect(getConversationTable().get('C9', '1.000001')!.via).toBe('user')
    expect(formatConversationsFor({ threadId: MINE }).join()).toContain('· read as the operator')
  })

  test('nobody can read it: refused, with what to do, and nothing is bound', async () => {
    slackRuntimeDeps.readThread = async () => { throw new Error('An API error occurred: not_in_channel') }
    await expect(bindConversation({ threadId: MINE }, 'slack:C9:1.000001')).rejects.toThrow("not bound: slack:C9:1.000001: the bot (<@UBOT>) isn't in slack:C9 (An API error occurred: not_in_channel). Ask the operator to invite it")
    withUser()
    await expect(bindConversation({ threadId: MINE }, 'slack:C9:1.000001')).rejects.toThrow('nor the operator is in slack:C9')
    slackRuntimeDeps.readThread = async () => { throw new Error('An API error occurred: thread_not_found') }
    await expect(bindConversation({ threadId: MINE }, 'slack:C9:1.000001')).rejects.toThrow("not bound: slack:C9:1.000001: it can't be read (An API error occurred: thread_not_found)")
    expect(getConversationTable().get('C9', '1.000001')).toBeUndefined()
  })

  test("a specialist never binds a thread only the operator can read: it could not answer there", async () => {
    withUser()
    slackRuntimeDeps.readThread = async () => 'user'
    await expect(bindConversation(food, 'slack:C1:1.000001')).rejects.toThrow(`not bound: slack:C1:1.000001: the bot isn't in slack:C1, so ${FOOD} could not answer there`)
    expect(getConversationTable().get('C1', '1.000001')).toBeUndefined()
  })

  test('Slack not connected: bound, and said to be unchecked', async () => {
    slackRuntimeDeps.readThread = async () => null
    expect(await bindConversation({ threadId: MINE }, 'slack:C9:1.000001')).toContain("not checked: Slack isn't connected; if the thread can't be read")
  })
})

describe('reply_to answers in the thread of one message', () => {
  const MSG = '1793000001.000100'
  const DM = 'slack:D0OP'

  test('main answering a DM message with reply_to posts in that message\'s thread and binds it to main', async () => {
    fakePost()
    getConversationTable().bind('D0OP', '0.000000', 'main')
    const out = await replyInConversation('main', DM, 'in thread', [], MSG)
    expect(posts).toEqual([`D0OP|${MSG}|in thread`])
    expect(out).toBe(`posted 1 message to ${DM}, in the thread of message ${MSG}; replies in it come back to main; its link: https://x.slack.com/archives/D0OP/p1000001?thread_ts=1793000001.000100`)
    expect(getConversationTable().get('D0OP', MSG)).toMatchObject({ specialist: 'main' })
  })

  test('the same through the bridge reply tool, with the ts in reply_to and the conversation in chat_id', async () => {
    fakePost()
    getConversationTable().bind('D0OP', '0.000000', 'main')
    const out = await executeTool('reply', { chat_id: DM, text: 'hi', reply_to: MSG }, 'main')
    expect(posts).toEqual([`D0OP|${MSG}|hi`])
    expect((out.content[0] as { text: string }).text).toContain(`in the thread of message ${MSG}`)
  })

  test("a message's ts as chat_id is still not a conversation (the tool text says to use reply_to)", async () => {
    fakePost()
    await expect(replyInConversation('main', `slack:D0OP:${MSG}`, 'x')).rejects.toThrow('is not an open conversation')
    expect(posts).toEqual([])
  })

  test("a DM's files go where its text went: the thread reply_to opens, else the DM's top level", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'slack-dm-files-'))
    try {
      const pdf = join(dir, 'a.pdf')
      writeFileSync(pdf, '%PDF')
      fakePost()
      const into: string[] = []
      slackRuntimeDeps.upload = async (channel, thread, files) => { into.push(`${channel}|${thread ?? '-'}|${files.map(f => f.name)}`); return { shared: [{ name: 'a.pdf' }], failed: [] } }
      getConversationTable().bind('D0OP', '0.000000', 'main')
      expect(await replyInConversation('main', DM, 'in thread', [pdf], MSG)).toBe(`posted 1 message to ${DM}, in the thread of message ${MSG}; replies in it come back to main; attached 1 file (a.pdf); its link: https://x.slack.com/archives/D0OP/p1000001?thread_ts=1793000001.000100`)
      expect(await replyInConversation('main', DM, 'top level', [pdf])).toBe(`posted 1 message to ${DM}; attached 1 file (a.pdf); its link: https://x.slack.com/archives/D0OP/p2000001`)
      expect(posts).toEqual([`D0OP|${MSG}|in thread`, 'D0OP|-|top level'])
      expect(into).toEqual([`D0OP|${MSG}|a.pdf`, 'D0OP|-|a.pdf'])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('a specialist answering a DM bound to it opens a thread bound to it', async () => {
    fakePost()
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('D0OP', '0.000000', FOOD)
    expect(await replyInConversation('r-food', DM, 'there', [], MSG)).toContain(`replies in it come back to ${FOOD}`)
    expect(posts).toEqual([`D0OP|${MSG}|there`])
    expect(getConversationTable().get('D0OP', MSG)).toMatchObject({ specialist: FOOD })
  })

  test('a thread the rules bound to another specialist while the first part posted is not taken from it', async () => {
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('D0OP', '0.000000', FOOD)
    posts.length = 0
    slackRuntimeDeps.post = async (c, t, text) => { posts.push(`${c}|${t}|${text}`); getConversationTable().bind('D0OP', MSG, OPS); return '1.000001' }
    expect(await replyInConversation('r-food', DM, 'x', [], MSG)).toContain(`not bound to ${FOOD}: it is already bound to ${OPS}`)
    expect(getConversationTable().get('D0OP', MSG)).toMatchObject({ specialist: OPS })
  })

  test('a long answer keeps every part in that thread', async () => {
    fakePost()
    getConversationTable().bind('D0OP', '0.000000', 'main')
    await replyInConversation('main', DM, 'para\n\n'.repeat(1200), [], MSG)
    expect(posts.length).toBeGreaterThan(1)
    expect(posts.every(p => p.startsWith(`D0OP|${MSG}|`))).toBe(true)
  })

  test('a reply_to that is not a message ts posts nothing and says so', async () => {
    fakePost()
    getConversationTable().bind('D0OP', '0.000000', 'main')
    await expect(replyInConversation('main', DM, 'x', [], 'not-a-ts')).rejects.toThrow('reply_to not-a-ts is not a Slack message ts')
    expect(posts).toEqual([])
    expect(getConversationTable().get('D0OP', MSG)).toBeUndefined()
  })

  test("in a thread conversation the post goes to the thread; reply_to naming another message is reported, its own root is not", async () => {
    fakePost()
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '5.000001', FOOD)
    expect(await replyInConversation('r-food', 'slack:C1:5.000001', 'a', [], '5.000001')).toBe('posted 1 message to slack:C1:5.000001; its link: https://x.slack.com/archives/C1/p1000001?thread_ts=5.000001')
    const out = await replyInConversation('r-food', 'slack:C1:5.000001', 'b', [], MSG)
    expect(out).toContain(`reply_to ${MSG} is not this thread's first message`)
    expect(out).toContain('posted to the thread as a whole')
    expect(posts).toEqual(['C1|5.000001|a', 'C1|5.000001|b'])
  })

  test("never under a message whose thread is another specialist's, or bound to a session", async () => {
    fakePost()
    session('r-food', FOOD_THREAD)
    getConversationTable().bind('C1', '0.000000', FOOD)
    getConversationTable().bind('C1', MSG, OPS)
    await expect(replyInConversation('r-food', 'slack:C1', 'x', [], MSG)).rejects.toThrow(`is bound to ${OPS}, not ${FOOD}`)
    getConversationTable().unwatch('C1', MSG)
    session('sw-listener', '1552619225032425525')
    getConversationTable().bind('C1', MSG, '1552619225032425525')
    await expect(replyInConversation('r-food', 'slack:C1', 'x', [], MSG)).rejects.toThrow(`is bound to 1552619225032425525, not ${FOOD}`)
    expect(posts).toEqual([])
  })

  test("a thread of the replier's own that already exists is answered, not rebound", async () => {
    fakePost()
    getConversationTable().bind('D0OP', '0.000000', 'main')
    getConversationTable().bind('D0OP', MSG, 'main')
    expect(await replyInConversation('main', DM, 'again', [], MSG)).toBe(`posted 1 message to ${DM}, in the thread of message ${MSG}; its link: https://x.slack.com/archives/D0OP/p1000001?thread_ts=${MSG}`)
    expect(posts).toEqual([`D0OP|${MSG}|again`])
  })

  test("a home_place post opens its own thread: reply_to there is refused, nothing posted", async () => {
    fakePost()
    session('r-food', FOOD_THREAD)
    configure(TOML.replace(`workdir = "/w/food"`, `workdir = "/w/food"\nhome_place = "slack:C7"`))
    await expect(replyInConversation('r-food', 'slack:C7', 'x', [], MSG)).rejects.toThrow('reply_to cannot be used on a post to')
    expect(posts).toEqual([])
  })

  test("a conversation's own session cannot open a thread (it would be a new conversation with another session)", async () => {
    fakePost()
    configure(TOML.replace(`reachable_by = ["role:anyone"]\n`, `reachable_by = ["role:anyone"]\nsessions = "per-conversation"\n`))
    session(`${FOOD}_c1`, FOOD_THREAD)
    getConversationTable().bind('C1', '0.000000', FOOD)
    await expect(replyInConversation(`${FOOD}_c1`, 'slack:C1', 'x', [], MSG)).rejects.toThrow("from a conversation's own session")
    expect(posts).toEqual([])
  })

  test('when the table cannot bind the thread, the post still lands and the result says follow-ups will not come back', async () => {
    fakePost()
    getConversationTable().bind('D0OP', '0.000000', 'main')
    getConversationTable().bind('C1', '1.000001', FOOD)
    getConversationTable().bind('C1', '2.000001', FOOD) // the table holds 3
    const out = await replyInConversation('main', DM, 'x', [], MSG)
    expect(posts).toEqual([`D0OP|${MSG}|x`])
    expect(out).toContain('its thread is not bound to main: the conversation table is full')
  })
})

describe('placeFileFor (a download for a specialist that reads only its own folder)', () => {
  test('a write-confined specialist gets a copy in <workdir>/.inbox; any other recipient gets nothing, so the download stands', () => {
    const { mkdtempSync, writeFileSync, readFileSync, realpathSync } = require('fs') as typeof import('fs')
    const { tmpdir } = require('os') as typeof import('os')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'place-file-')))
    try {
      const src = join(root, 'F1-a.pdf'); writeFileSync(src, 'bytes')
      const work = join(root, 'work'); require('fs').mkdirSync(work)
      const p = placeFileFor({ canOnlyWriteTo: 'workdir', workdir: work }, src, 'a.pdf')!
      expect(p.startsWith(join(work, '.inbox') + '/')).toBe(true)
      expect(readFileSync(p, 'utf8')).toBe('bytes')
      expect(placeFileFor({ workdir: work }, src, 'a.pdf')).toBeUndefined()
      expect(placeFileFor(undefined, src, 'a.pdf')).toBeUndefined()
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('reply with an idempotency_key', () => {
  const realApi = slackRuntimeDeps.api
  // A thread as Slack keeps it: each post lands with its metadata, and the thread can be read back with it.
  let thread: { ts: string; text: string; root?: string; under?: string; metadata?: { event_type: string; event_payload: { key: string } } }[] = []
  let reads = 0
  const keyedSlack = () => {
    thread = []; reads = 0
    let n = 0
    // 9.000002 is a reply in 9.000001's thread: Slack posts a reply to it into 9.000001's thread, and reading from it starts with it.
    // Any other ts is a root (a message with no replies yet, until a post lands in its thread).
    const rootOf = (ts: string) => ts === '9.000002' ? '9.000001' : ts
    slackRuntimeDeps.post = async (_c, t, text, _app, key) => { const ts = `${500 + ++n}.000001`; thread.push({ ts, text, ...(t && { root: rootOf(t), under: t }), ...(key && { metadata: { event_type: 'hydra_idem', event_payload: { key } } }) }); return ts }
    slackRuntimeDeps.api = () => ({ history: async () => ({ messages: [] }), replies: async a => {
      reads++
      const root = rootOf(a.ts)
      const first = a.ts === '9.000002' ? { ts: '9.000002', thread_ts: root } : { ts: a.ts }
      return { messages: [first, ...thread.filter(m => m.root === root).map(m => ({ ...m, thread_ts: root }))] }
    } })
  }
  const forget = () => { for (const e of listIdempotencyEntries()) clearIdempotency(e.key) }
  beforeEach(() => { session('r-food', FOOD_THREAD); getConversationTable().bind('C1', '9.000001', FOOD); keyedSlack() })
  afterEach(() => { slackRuntimeDeps.api = realApi; forget() })

  test('posted twice with one key: one message, and the same link back', async () => {
    const first = await replyInConversation('r-food', 'slack:C1:9.000001', 'the answer', [], undefined, 'job-113:v2')
    expect(first).toBe('posted 1 message to slack:C1:9.000001; its link: https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001')
    const again = await replyInConversation('r-food', 'slack:C1:9.000001', 'the answer', [], undefined, 'job-113:v2')
    expect(again).toBe('already posted with idempotency_key job-113:v2: https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001. Nothing was posted again')
    expect(thread.map(m => m.text)).toEqual(['the answer'])
    // Only the first part carries the key; another key is another post.
    expect(thread[0]!.metadata).toEqual({ event_type: 'hydra_idem', event_payload: { key: 'job-113:v2' } })
    expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'v3', [], undefined, 'job-113:v3')).toContain('posted 1 message')
    expect(thread).toHaveLength(2)
    // A post's record is no key still guarding a spawn or a delivery: health does not count it as active.
    expect(((await handleCLIRequest(req('health', {}))).data as { idempotency: unknown }).idempotency).toEqual({ active: 0 })
  })

  test('a lost store: the message is found in the thread by its metadata, and not posted again', async () => {
    await replyInConversation('r-food', 'slack:C1:9.000001', 'para one\n\n'.repeat(800), [], undefined, 'job-7:v1')
    expect(thread).toHaveLength(3)
    expect(thread.slice(1).every(m => !m.metadata)).toBe(true)
    forget()   // hydra died after Slack took the post and before the key was stored
    expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'para one\n\n'.repeat(800), [], undefined, 'job-7:v1')).toBe('already posted with idempotency_key job-7:v1: https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001. Nothing was posted again (whether all of its text landed is not known: check the thread)')
    expect(thread).toHaveLength(3)
    // Found once, then stored under its root: a repeat naming the root does not read the thread, so it holds with Slack unreachable.
    const before = reads
    await replyInConversation('r-food', 'slack:C1:9.000001', 'x', [], undefined, 'job-7:v1')
    expect(reads).toBe(before)
    slackRuntimeDeps.api = () => null
    expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'x', [], undefined, 'job-7:v1')).toContain('Nothing was posted again')
  })

  test('two calls with one key at once: the second waits, and posts nothing', async () => {
    const [a, b] = await Promise.all([1, 2].map(() => replyInConversation('r-food', 'slack:C1:9.000001', 'once', [], undefined, 'race')))
    expect(a).toContain('posted 1 message')
    expect(b).toContain('Nothing was posted again')
    expect(thread).toHaveLength(1)
  })

  test('a thread hydra cannot read refuses before posting; a bad key is refused; no key posts as before', async () => {
    slackRuntimeDeps.api = () => ({ history: async () => ({ messages: [] }), replies: async () => { throw new Error('An API error occurred: missing_scope') } })
    await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', [], undefined, 'k1')).rejects.toThrow('nothing was posted: hydra could not read the thread of 9.000001 to check for an earlier post with this idempotency_key (An API error occurred: missing_scope)')
    slackRuntimeDeps.api = () => null
    await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', [], undefined, 'k1')).rejects.toThrow('nothing was posted: Slack is not connected')
    await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', [], undefined, ' k ')).rejects.toThrow('idempotency_key must be one line')
    expect(thread).toEqual([])
    expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'plain')).toBe('posted 1 message to slack:C1:9.000001; its link: https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001')
    expect(thread[0]!.metadata).toBeUndefined()
  })

  test('a top-level post is stored but never searched for: with its store lost, a repeat posts again', async () => {
    getConversationTable().bind('D0OP', '0.000000', 'main')
    const first = await replyInConversation('main', 'slack:D0OP', 'hi', [], undefined, 'top')
    expect(first).toContain('its link: https://x.slack.com/archives/D0OP/p501000001')
    expect(await replyInConversation('main', 'slack:D0OP', 'hi', [], undefined, 'top')).toContain('Nothing was posted again')
    forget()
    expect(await replyInConversation('main', 'slack:D0OP', 'hi', [], undefined, 'top')).toContain('posted 1 message')
    expect(reads).toBe(0)
  })

  test('hydra post: twice with one key gives one message and the same permalink, reused the second time', async () => {
    const post = (extra: Record<string, unknown> = {}) => handleCLIRequest({ ...req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'job-9:v1', text: 'team wording' }), ...extra })
    const first = await post()
    expect(first).toMatchObject({ ok: true, data: { ts: '501.000001', permalink: 'https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001', reused: false } })
    expect(await post()).toMatchObject({ ok: true, data: { ts: '501.000001', permalink: 'https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001', reused: true } })
    expect(thread.map(m => m.text)).toEqual(['team wording'])
    expect(thread[0]!.metadata).toEqual({ event_type: 'hydra_idem', event_payload: { key: 'job-9:v1' } })
    // The same key, through reply into the same thread, is the same post.
    expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'team wording', [], undefined, 'job-9:v1')).toContain('Nothing was posted again')
    // A lost store: found in the thread by its metadata.
    forget()
    expect(await post()).toMatchObject({ ok: true, data: { ts: '501.000001', reused: true } })
    expect(thread).toHaveLength(1)
    // Only from the operator's shell: a session's call is refused before anything is read or posted.
    const fromSession = await handleCLIRequest({ ...req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'k2', text: 'x' }), caller: { inSession: true } })
    expect(fromSession).toMatchObject({ ok: false, error: expect.stringContaining("hydra post is the operator's") })
    expect(thread).toHaveLength(1)
  })

  test("--to a reply's ts: one read gives the root, and the post is keyed, linked and answered by it; the reply's ts and the root are one key", async () => {
    const post = (to: string) => handleCLIRequest(req('post', { as: 'app:default', to, key: 'job-61:v1', text: 'answer' }))
    expect(await post('slack:C1:9.000002')).toMatchObject({ ok: true, data: { reused: false, thread_ts: '9.000001', permalink: 'https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001' } })
    expect(reads).toBe(1)
    expect(thread.map(m => m.under)).toEqual(['9.000001'])   // posted into the root's thread, never under the reply
    expect(await post('slack:C1:9.000001')).toMatchObject({ ok: true, data: { reused: true, thread_ts: '9.000001' } })
    expect(await post('slack:C1:9.000002')).toMatchObject({ ok: true, data: { reused: true, thread_ts: '9.000001' } })
    // A reply keyed in a conversation bound by the reply's ts is the same post as well.
    getConversationTable().bind('C1', '9.000002', FOOD)
    expect(await replyInConversation('r-food', 'slack:C1:9.000002', 'answer', [], undefined, 'job-61:v1')).toContain('Nothing was posted again')
    // After a lost store, found by its key in the root's thread whichever message --to names.
    forget()
    expect(await post('slack:C1:9.000002')).toMatchObject({ ok: true, data: { reused: true, thread_ts: '9.000001', files_known: false } })
    expect(thread).toHaveLength(1)
    // A message with no replies is its own root.
    expect(await post('slack:C1:8.000001')).toMatchObject({ ok: true, data: { reused: false, thread_ts: '8.000001' } })
    // A new key in the conversation bound by the reply's ts posts into the root's thread too.
    expect(await replyInConversation('r-food', 'slack:C1:9.000002', 'more', [], undefined, 'job-61:v2')).toContain('its link: https://x.slack.com/archives/C1/p503000001?thread_ts=9.000001')
    expect(thread.at(-1)!.under).toBe('9.000001')
  })

  test("a keyed DM reply_to naming a reply inside a thread is refused before posting (its thread would never hear an answer); naming the root posts there", async () => {
    getConversationTable().bind('D0OP', '0.000000', 'main')
    await expect(replyInConversation('main', 'slack:D0OP', 'in the thread', [], '9.000002', 'job-62:v1')).rejects.toThrow('reply_to 9.000002 is a reply inside the thread of message 9.000001: nothing was posted. Answer that thread with reply_to 9.000001')
    expect(thread).toEqual([])
    expect(getConversationTable().get('D0OP', '9.000002', 'default')).toBeUndefined()
    expect(await replyInConversation('main', 'slack:D0OP', 'in the thread', [], '9.000001', 'job-62:v1')).toContain('its link: https://x.slack.com/archives/D0OP/p501000001?thread_ts=9.000001')
    expect(thread.map(m => m.under)).toEqual(['9.000001'])
  })

  test('the reply_to refusal comes before the store: a key already posted to the root is refused, not reused, through a reply\'s ts, and no file goes', async () => {
    getConversationTable().bind('D0OP', '0.000000', 'main')
    const dir = mkdtempSync(join(tmpdir(), 'slack-keyed-dm-'))
    try {
      const pdf = join(dir, 'a.pdf'); writeFileSync(pdf, '%PDF')
      const sent: string[] = []
      slackRuntimeDeps.upload = async (_c, t, fs, _app, shared) => { for (const x of fs) { sent.push(`${t}|${x.name}`); shared?.({ name: x.name, id: 'F1' }) } return { shared: fs.map(x => ({ name: x.name, id: 'F1' })), failed: [] } }
      expect(await replyInConversation('main', 'slack:D0OP', 'in the thread', [], '9.000001', 'job-63:v1')).toContain('posted 1 message')
      await expect(replyInConversation('main', 'slack:D0OP', 'in the thread', [pdf], '9.000002', 'job-63:v1')).rejects.toThrow('reply_to 9.000002 is a reply inside the thread of message 9.000001: nothing was posted')
      expect(sent).toEqual([])
      expect(thread).toHaveLength(1)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('hydra post refuses before posting: no thread, another app in --to, an app hydra.toml does not declare, a bad --as', async () => {
    const post = (params: Record<string, unknown>) => handleCLIRequest(req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'k', text: 'x', ...params }))
    expect(await post({ to: 'slack:C1' })).toMatchObject({ ok: false, error: expect.stringContaining('--to must be a thread') })
    expect(await post({ to: 'slack:sales:C1:9.000001' })).toMatchObject({ ok: false, error: expect.stringContaining('--to names app sales') })
    expect(await post({ as: 'app:nope' })).toMatchObject({ ok: false })
    expect(await post({ as: 'default' })).toMatchObject({ ok: false, error: expect.stringContaining('--as must be app:<id>') })
    expect(await post({ text: '  ' })).toMatchObject({ ok: false, error: expect.stringContaining('the text is empty') })
    expect(thread).toEqual([])
  })

  describe('files under the key', () => {
    let dir = '', a = '', b = ''
    // Files as Slack takes them: each lands in the thread with an id, except one named in `refuse` (true: Slack gave no clear answer).
    let uploaded: string[] = []
    let refuse = new Map<string, boolean>()
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'slack-keyed-files-'))
      a = join(dir, 'step1.png'); b = join(dir, 'step2.png')
      writeFileSync(a, 'png1'); writeFileSync(b, 'png2')
      uploaded = []; refuse = new Map()
      let id = 0
      slackRuntimeDeps.upload = async (_c, t, files, _app, shared) => {
        const out: UploadResult = { shared: [], failed: [] }
        for (const f of files) {
          if (refuse.has(f.name)) { const unknown = refuse.get(f.name)!; out.failed.push({ name: f.name, why: unknown ? 'A request error occurred: timeout' : 'An API error occurred: ratelimited', unknown }); if (unknown) shared?.({ name: f.name, unknown: true }); continue }
          const done = { name: f.name, id: `F${++id}` }
          uploaded.push(`${t}|${f.name}`); out.shared.push(done); shared?.(done)
        }
        return out
      }
    })
    afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

    test('posted twice with one key: the files go once, and the repeat names them with their ids', async () => {
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'see the steps', [a, b], undefined, 'job-5:v1'))
        .toBe('posted 1 message to slack:C1:9.000001; attached 2 files (step1.png F1, step2.png F2); its link: https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001')
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'see the steps', [a, b], undefined, 'job-5:v1'))
        .toBe('already posted with idempotency_key job-5:v1: https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001, with step1.png F1, step2.png F2. Nothing was posted again')
      expect(uploaded).toEqual(['9.000001|step1.png', '9.000001|step2.png'])
      expect(thread).toHaveLength(1)
    })

    test('a file that failed is sent by the repeat, and only it; the entry keeps its owner and its 30 days', async () => {
      refuse.set('step2.png', false)
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'see the steps', [a, b], undefined, 'job-6:v1'))
        .toContain('attached 1 file (step1.png F1); step2.png did not attach: An API error occurred: ratelimited')
      const entry = { ...listIdempotencyEntries()[0]! }
      refuse.clear()
      await Bun.sleep(2)
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'see the steps', [a, b], undefined, 'job-6:v1'))
        .toBe('already posted with idempotency_key job-6:v1: https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001, with step1.png F1. Its text was not posted again; the files that had not gone: attached 1 file (step2.png F2)')
      expect(uploaded).toEqual(['9.000001|step1.png', '9.000001|step2.png'])
      expect(thread).toHaveLength(1)
      expect(listIdempotencyEntries()[0]).toMatchObject({ sessionId: entry.sessionId, createdAt: entry.createdAt, expiresAt: entry.expiresAt })
    })

    test('a file Slack gave no clear answer for is stored as unknown and never sent again under the key', async () => {
      refuse.set('step2.png', true)
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'see the steps', [a, b], undefined, 'job-7:v1')).toContain('step2.png may have attached')
      refuse.clear()
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'see the steps', [a, b], undefined, 'job-7:v1'))
        .toBe('already posted with idempotency_key job-7:v1: https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001, with step1.png F1, step2.png (no clear answer from Slack: it may be there). Nothing was posted again')
      expect(uploaded).toEqual(['9.000001|step1.png'])
    })

    test('two files with one name are refused before anything posts with a key, and sent as they are without one', async () => {
      mkdirSync(join(dir, 'other'))
      const twin = join(dir, 'other', 'step1.png')
      writeFileSync(twin, 'png3')
      await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', [a, twin], undefined, 'job-9:v1')).rejects.toThrow('nothing was posted: two files are named step1.png')
      expect(await handleCLIRequest(req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'job-9:v2', text: 'x', files: [a, twin] }))).toMatchObject({ ok: false, error: expect.stringContaining('two files are named step1.png') })
      expect(thread).toEqual([])
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'x', [a, twin])).toContain('attached 2 files (step1.png F1, step1.png F2)')
    })

    test('found by its metadata after a lost store: which files went is not known, so none are sent', async () => {
      await replyInConversation('r-food', 'slack:C1:9.000001', 'see the steps', [a], undefined, 'job-8:v1')
      forget()
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'see the steps', [a, b], undefined, 'job-8:v1'))
        .toContain('Nothing was posted again (whether all of its text landed is not known: check the thread); no files were sent: which of its files went is not known (the post was found by its key in the thread, or stored before hydra kept its files)')
      expect(uploaded).toEqual(['9.000001|step1.png'])
    })

    test('two calls with one key at once: the files go once', async () => {
      await Promise.all([1, 2].map(() => replyInConversation('r-food', 'slack:C1:9.000001', 'once', [a, b], undefined, 'race-files')))
      expect(uploaded).toEqual(['9.000001|step1.png', '9.000001|step2.png'])
    })


    test('a post whose text stopped partway: its files are not sent, and a repeat is refused, never counted as posted or posted again', async () => {
      let n = 0
      const realPostNow = slackRuntimeDeps.post
      slackRuntimeDeps.post = async (...a) => { if (++n === 2) throw new Error('An API error occurred: ratelimited'); return realPostNow(...a) }
      await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'para one\n\n'.repeat(800), [a], undefined, 'job-11:v1')).rejects.toThrow(/^reply failed after 1 of 3 .*; its files were not sent$/)
      slackRuntimeDeps.post = realPostNow
      const refused = 'already posted with idempotency_key job-11:v1, but it stopped partway: only its start landed (https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001). Nothing was posted again and no files were sent; send the rest under a new key'
      await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'para one\n\n'.repeat(800), [a], undefined, 'job-11:v1')).rejects.toThrow(refused)
      // hydra post: refused too, so it exits 1.
      expect(await handleCLIRequest(req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'job-11:v1', text: 'x', files: [a] }))).toEqual(expect.objectContaining({ ok: false, error: refused }))
      expect(thread).toHaveLength(1)
      expect(uploaded).toEqual([])
      // One fact, one field: the entry's status says so, and check-key reports it.
      expect(await handleCLIRequest(req('check-key', { key: 'slack-post:C1:9.000001:job-11:v1' }))).toMatchObject({ ok: true, data: { status: 'partial' } })
    })

    test('an entry stored before hydra kept completeness or files (or found in Slack): reused as posted, and no files sent', async () => {
      recordPostedReply('slack-post:C1:9.000001:job-14:v1', 'r-food', { channel: 'C1', threadTs: '9.000001', ts: '400.000001', permalink: 'https://x.slack.com/archives/C1/p400000001?thread_ts=9.000001' }, 'completed')
      expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'x', [a], undefined, 'job-14:v1'))
        .toBe('already posted with idempotency_key job-14:v1: https://x.slack.com/archives/C1/p400000001?thread_ts=9.000001. Nothing was posted again (whether all of its text landed is not known: check the thread); no files were sent: which of its files went is not known (the post was found by its key in the thread, or stored before hydra kept its files)')
      expect(thread).toEqual([])
      expect(uploaded).toEqual([])
    })

    test('hydra post: a file Slack gave no clear answer for is in `unknown` only, never in `files` or `failed`, and a retry does not send it', async () => {
      const post = () => handleCLIRequest(req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'job-15:v1', text: 'wording', files: [a, b] }))
      refuse.set('step2.png', true)
      const first = await post()
      expect(first).toMatchObject({ ok: true, data: { files: [{ name: 'step1.png', id: 'F1' }], unknown: [{ name: 'step2.png', why: 'A request error occurred: timeout' }], failed: [] } })
      expect(JSON.stringify((first.data as { files: unknown }).files)).not.toContain('step2.png')
      refuse.clear()
      expect(await post()).toMatchObject({ ok: true, data: { reused: true, files: [{ name: 'step1.png', id: 'F1' }], unknown: [{ name: 'step2.png' }], failed: [] } })
      expect(uploaded).toEqual(['9.000001|step1.png'])
    })
    test('hydra post --file: the ids come back, and the ones that failed; the retry with the key sends only those', async () => {
      const post = (files = [a, b]) => handleCLIRequest(req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'job-10:v1', text: 'wording', files }))
      refuse.set('step2.png', false)
      expect(await post()).toMatchObject({ ok: true, data: { reused: false, files: [{ name: 'step1.png', id: 'F1' }], files_known: true, failed: [{ name: 'step2.png', why: 'An API error occurred: ratelimited' }], unknown: [], text_known: true } })
      refuse.clear()
      expect(await post()).toMatchObject({ ok: true, data: { ts: '501.000001', reused: true, files: [{ name: 'step1.png', id: 'F1' }, { name: 'step2.png', id: 'F2' }], failed: [] } })
      expect(await post()).toMatchObject({ ok: true, data: { reused: true, files: [{ name: 'step1.png', id: 'F1' }, { name: 'step2.png', id: 'F2' }], failed: [] } })
      expect(uploaded).toEqual(['9.000001|step1.png', '9.000001|step2.png'])
      expect(thread).toHaveLength(1)
      // A lost store: the post is found, its files are not known, and nothing is sent.
      forget()
      expect(await post()).toMatchObject({ ok: true, data: { reused: true, files: [], files_known: false, failed: [] } })
      expect(uploaded).toHaveLength(2)
      // Files are checked before anything posts.
      expect(await handleCLIRequest(req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'k-bad', text: 'x', files: ['step1.png'] }))).toMatchObject({ ok: false, error: expect.stringContaining('nothing was posted: step1.png is not an absolute path') })
      expect(await handleCLIRequest(req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'k-bad', text: 'x', files: 'step1.png' }))).toMatchObject({ ok: false, error: expect.stringContaining('files must be a list of paths') })
      expect(thread).toHaveLength(1)
    })
  })



  test('hydra post: a first part that landed with no answer leaves no record; the retry finds it by its key, and says whether all of its text landed is not known', async () => {
    const realPostNow = slackRuntimeDeps.post
    slackRuntimeDeps.post = async (...a) => { await realPostNow(...a); throw new Error('A request error occurred: timeout') }
    const post = () => handleCLIRequest(req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'job-16:v1', text: 'para one\n\n'.repeat(800) }))
    expect(await post()).toMatchObject({ ok: false, error: expect.stringContaining("part 1's outcome is unknown") })
    slackRuntimeDeps.post = realPostNow
    expect(await post()).toMatchObject({ ok: true, data: { reused: true, ts: '501.000001', text_known: false } })
    expect(thread).toHaveLength(1)
    // A post hydra saw through to its last part is known whole.
    expect(await handleCLIRequest(req('post', { as: 'app:default', to: 'slack:C1:9.000001', key: 'job-17:v1', text: 'x' }))).toMatchObject({ ok: true, data: { reused: false, text_known: true } })
  })

  test('a post in several parts is stored, and linked, by its first part', async () => {
    expect(await replyInConversation('r-food', 'slack:C1:9.000001', 'para one\n\n'.repeat(800), [], undefined, 'job-18:v1')).toBe('posted 3 messages to slack:C1:9.000001; its link: https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001')
    expect(listIdempotencyEntries()[0]).toMatchObject({ status: 'completed', posted: { ts: '501.000001', permalink: 'https://x.slack.com/archives/C1/p501000001?thread_ts=9.000001' } })
  })
  test("a caller the conversation is not bound to is refused by the guard, even with a key another caller stored", async () => {
    await replyInConversation('r-food', 'slack:C1:9.000001', 'mine', [], undefined, 'job-12:v1')
    session('r-ops', 'C0OPS:1.000001')
    await expect(replyInConversation('r-ops', 'slack:C1:9.000001', 'mine', [], undefined, 'job-12:v1')).rejects.toThrow('a reply goes only to a conversation bound to your specialist')
    expect(thread).toHaveLength(1)
  })

  test('a thread the bot is not in says to invite it; a thread past what hydra reads is refused, not taken as "not there"', async () => {
    slackRuntimeDeps.api = () => ({ history: async () => ({ messages: [] }), replies: async () => { throw new Error('An API error occurred: not_in_channel') } })
    await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', [], undefined, 'k2')).rejects.toThrow('(An API error occurred: not_in_channel: invite the bot to the channel)')
    slackRuntimeDeps.api = () => ({ history: async () => ({ messages: [] }), replies: async () => ({ messages: [{ ts: '9.000001' }], next: 'more' }) })
    await expect(replyInConversation('r-food', 'slack:C1:9.000001', 'x', [], undefined, 'k2')).rejects.toThrow('the thread is longer than the 1000 messages hydra reads for a key')
    expect(thread).toEqual([])
  })

  test('a Discord reply with a key is refused, not posted without it', async () => {
    const r = await executeTool('reply', { chat_id: '123456789012345678', text: 'x', idempotency_key: 'k' }, undefined)
    expect(r.isError).toBe(true)
    expect((r.content[0] as { text: string }).text).toContain('idempotency_key is for Slack conversations only: nothing was posted')
  })
})

describe('react in a Slack conversation, and the link reply returns', () => {
  const realReact = reactionDeps.react
  const realAuthor = slackRuntimeDeps.author
  const realEdit = slackRuntimeDeps.edit
  let reacted: unknown[][] = []
  let reads = 0
  beforeEach(() => {
    session('r-food', FOOD_THREAD); session('r-ops', OPS_THREAD)
    getConversationTable().bind('C1', '9.000001', FOOD)
    reacted = []; reads = 0
    reactionDeps.react = async (...a) => { reacted.push(a) }
    // A message of thread 9.000001 is found in it; any other is not (as Slack's read of the thread says).
    slackRuntimeDeps.author = async (_c, ts, thread) => { reads++; if (thread !== '9.000001' || !ts.startsWith('9.')) throw new Error(`message ${ts} was not found in C1`); return 'other' }
  })
  afterEach(() => { reactionDeps.react = realReact; slackRuntimeDeps.author = realAuthor; slackRuntimeDeps.edit = realEdit })
  const react = (args: Record<string, unknown>, who = 'r-food') => executeTool('react', { chat_id: 'slack:C1:9.000001', message_id: '9.000002', emoji: 'hourglass_flowing_sand', ...args }, who)
  const text = (r: Awaited<ReturnType<typeof executeTool>>) => (r.content[0] as { text: string }).text

  test("adds a reaction, and with remove takes the bot's own off: through the app that heard the conversation, one read and one reaction each", async () => {
    expect(text(await react({}))).toBe('added :hourglass_flowing_sand: on 9.000002 in slack:C1:9.000001')
    expect(text(await react({ remove: true }))).toBe('removed :hourglass_flowing_sand: from 9.000002 in slack:C1:9.000001')
    expect(text(await react({ emoji: ':white_check_mark:' }))).toBe('added :white_check_mark: on 9.000002 in slack:C1:9.000001')
    expect(reacted).toEqual([
      ['C1', '9.000002', 'hourglass_flowing_sand', 'default', false],
      ['C1', '9.000002', 'hourglass_flowing_sand', 'default', true],
      ['C1', '9.000002', 'white_check_mark', 'default', false],
    ])
    expect(reads).toBe(3)
  })

  test('refused before any reaction: a conversation not the caller\'s, a message outside it, an emoji that is not a Slack name, a ts that is not one', async () => {
    const refused = async (r: Promise<Awaited<ReturnType<typeof executeTool>>>, why: string) => { const out = await r; expect(out.isError).toBe(true); expect(text(out)).toContain(why) }
    await refused(react({}, 'r-ops'), 'a reaction goes only to a conversation bound to your specialist')
    await refused(react({ message_id: '7.000001' }), 'message 7.000001 was not found in C1')
    await refused(react({ emoji: '✅' }), 'is not a Slack emoji name')
    await refused(react({ message_id: '9.2' }), 'is not a Slack message ts')
    // A channel's top level holds every top-level message there, others' too: refused even when it is the caller's conversation (a DM's is the DM's own).
    getConversationTable().bind('C1', '0.000000', FOOD)
    const before = reads
    await refused(react({ chat_id: 'slack:C1', message_id: '1793000001.000100' }), "slack:C1 is a channel's top level")
    expect(reads).toBe(before)
    expect(reacted).toEqual([])
  })

  test('a reaction already there, or already gone, is the state asked for, and said as such; any other refusal from Slack is said', async () => {
    reactionDeps.react = async (_c, _t, _n, _a, remove) => { throw new Error(remove ? 'An API error occurred: no_reaction' : 'An API error occurred: already_reacted') }
    expect(text(await react({}))).toBe(':hourglass_flowing_sand: was already on 9.000002 in slack:C1:9.000001: nothing changed')
    expect(text(await react({ remove: true }))).toBe(':hourglass_flowing_sand: was not on 9.000002 in slack:C1:9.000001: nothing changed')
    reactionDeps.react = async () => { throw new Error('An API error occurred: missing_scope') }
    const r = await react({})
    expect(r.isError).toBe(true)
    expect(text(r)).toContain('react failed: An API error occurred: missing_scope')
    // The app's connection is down: refused, as hydra's own ack goes through that same connection.
    reactionDeps.react = realReact
    expect(text(await react({}))).toContain('react failed: Slack is not connected for app default')
  })

  test("a reply with no key gives its first message's link, and edit_message takes that link: a status line the bot can change or take back", async () => {
    slackRuntimeDeps.post = async () => '1793000001.000200'   // a ts as Slack writes one: ten digits, then six
    const said = await replyInConversation('r-food', 'slack:C1:9.000001', '_Checking…_')
    expect(said).toBe('posted 1 message to slack:C1:9.000001; its link: https://x.slack.com/archives/C1/p1793000001000200?thread_ts=9.000001')
    const link = said.slice(said.indexOf('https://'))
    slackRuntimeDeps.author = async () => 'app'
    const edits: string[] = []
    slackRuntimeDeps.edit = async (c, ts, t) => { edits.push(`${c}|${ts}|${t}`) }
    expect(text(await executeTool('edit_message', { link, text: '_Checking again…_' }, 'r-food'))).toBe('edited 1793000001.000200 in slack:C1:9.000001')
    expect(edits).toEqual(['C1|1793000001.000200|_Checking again…_'])
  })
})
