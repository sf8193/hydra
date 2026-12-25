// A reply's ts binds its parent thread across every bind entry point: bind_conversation (self),
// bind_conversation with target (main / router), and hydra conversations bind (operatorBind).
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, gateway } from '../../../infra/config.js'
import { registry } from '../../../sessions/registry.js'
import { transport } from '../../../sessions/bridge-transport.js'
import { setSpecialistThread, _reloadSpecialists } from '../../../sessions/specialists.js'
import { _setHydraConfigForTesting } from '../../../infra/hydra-config.js'
import {
  bindConversation,
  getConversationTable,
  operatorBind,
  slackRuntimeDeps,
  TOOL_BIND_MAX,
  ROUTER_BIND_MAX,
  bindSlackDelivery,
} from '../runtime.js'
import { parentTsOf, readThreadFromApi } from '../thread-root.js'
import type { SlackApi } from '../catchup.js'
import * as slackTargets from '../../../app/targets.js'
import { BASE, hydra, view } from './slack-config.js'

bindSlackDelivery(slackTargets)
process.stderr.write = (() => true) as any

const FOOD = 'food-t'
const FOOD_THREAD = 'food-thread-1'
const ROUTER_THREAD = '1552619225032425001'
const MINE = '1552619225032425525'
const OTHER = '1552619225032425526'
const LEDGER = '1552619225032425527'
const PARENT = '1793732224.093001'
const REPLY = '1793732224.093099'

const TOML = `${BASE.replace(
  'socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"',
  'socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"\noperator_token_env = "HYDRA_SLACK_USER_TOKEN"\nrouter = "specialist:slack-router"',
)}
[people.olive]
addresses = ["slack:UOWNER"]
roles = ["owner"]
[specialists.${FOOD}]
workdir = "/w/food"
reachable_by = ["role:anyone"]
[[rules]]
place = "slack:C1"
target = "specialist:${FOOD}"
[specialists.slack-router]
workdir = "/w/router"
`

const TWO_APPS_TOML = TOML.replace(
  'operator_token_env = "HYDRA_SLACK_USER_TOKEN"\n',
  '',
).replace(
  '[people.olive]',
  '[slack.apps.desk]\nbot_token_env = "DESK_SLACK_BOT_TOKEN"\nsocket_token_env = "DESK_SLACK_APP_TOKEN"\noperator_token_env = "HYDRA_SLACK_USER_TOKEN"\n[people.olive]',
)

const realView = slackRuntimeDeps.view
const realRead = slackRuntimeDeps.readThread
const realSend = gateway.send
const realPost = slackRuntimeDeps.post
const sentThreads: string[] = []

function configure(toml = TOML, maxConversations = 20) {
  _setHydraConfigForTesting(hydra(toml))
  const v = view(toml, { maxConversations })
  slackRuntimeDeps.view = () => v
}

function live(id: string, threadId: string) {
  transport.bridges.set(id, {} as any)
  registry.set(id, {
    sessionId: id,
    tmuxName: id,
    threadId,
    threadUrl: `https://chat.example/t/${threadId}`,
    sessionType: 'thread_owner',
    engine: 'claude',
    createdAt: Date.now(),
  } as any)
}

beforeEach(() => {
  sentThreads.length = 0
  configure()
  setSpecialistThread(FOOD, FOOD_THREAD)
  setSpecialistThread('slack-router', ROUTER_THREAD)
  live('sw-mine', MINE)
  live('sw-other', OTHER)
  live('sw-ledger', LEDGER)
  live('slack-router', ROUTER_THREAD)
  ;(gateway as any).send = async (to: string, text: string) => { sentThreads.push(`${to}|${text}`); return { id: '1', channelId: to } }
  slackRuntimeDeps.post = async () => '99.000001'
  slackRuntimeDeps.readThread = (async (_ch: string, ts: string) => ({ via: 'bot', root: ts === REPLY ? PARENT : ts })) as any
})

afterEach(() => {
  for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs, e.app)
  for (const id of ['sw-mine', 'sw-other', 'sw-ledger', 'slack-router', 'sw-host']) { registry.delete(id); transport.bridges.delete(id) }
  registry.deleteThread(`C9:${PARENT}`)
  slackRuntimeDeps.view = realView
  slackRuntimeDeps.readThread = realRead
  slackRuntimeDeps.post = realPost
  ;(gateway as any).send = realSend
  _setHydraConfigForTesting(undefined)
  rmSync(join(STATE_DIR, 'specialist-threads.json'), { force: true })
  rmSync(join(STATE_DIR, 'slack-watches.json'), { force: true })
  _reloadSpecialists()
})

describe('PR 1: a reply ts binds its parent thread', () => {
  test('bind_conversation resolves a reply ts to its parent, binds the parent, and says it was a reply', async () => {
    const out = await bindConversation({ threadId: MINE }, `slack:C9:${REPLY}`)
    expect(out).toContain(REPLY)
    expect(out).toContain('reply')
    expect(out).toContain(`slack:C9:${PARENT}`)
    expect(out).not.toContain('Bound through')
    expect(getConversationTable().get('C9', PARENT)?.specialist).toBe(MINE)
    expect(getConversationTable().get('C9', REPLY)).toBeUndefined()
  })

  test('every post-read check uses the parent: hosted, already bound, takeover, count, table', async () => {
    // 1. Hosted check runs on parent: a reply inside a hydra session's own thread is refused.
    live('sw-host', `C9:${PARENT}`)
    registry.setThread(`C9:${PARENT}`, 'sw-host')
    await expect(bindConversation({ threadId: MINE }, `slack:C9:${REPLY}`)).rejects.toThrow(`slack:C9:${PARENT} is a hydra session's own thread`)
    expect(getConversationTable().get('C9', PARENT)).toBeUndefined()
    expect(getConversationTable().get('C9', REPLY)).toBeUndefined()
    registry.deleteThread(`C9:${PARENT}`)

    // 2. Already bound to another session: refused on parent.
    getConversationTable().bind('C9', PARENT, OTHER, 'tool')
    await expect(bindConversation({ threadId: MINE }, `slack:C9:${REPLY}`)).rejects.toThrow(`slack:C9:${PARENT} is bound to ${OTHER}`)
    expect(getConversationTable().get('C9', REPLY)).toBeUndefined()

    // 3. Specialist takeover uses parent and alerts the session holding the parent.
    getConversationTable().bind('C1', PARENT, OTHER, 'tool')
    const taken = await bindConversation({ threadId: FOOD_THREAD }, `slack:C1:${REPLY}`)
    expect(taken).toContain(`slack:C1:${PARENT}`)
    expect(getConversationTable().get('C1', PARENT)?.specialist).toBe(FOOD)
    expect(getConversationTable().get('C1', REPLY)).toBeUndefined()
    expect(sentThreads.some(s => s.startsWith(`${OTHER}|`) && s.includes(`slack:C1:${PARENT}`))).toBe(true)

    // 4. Count check uses parent: re-binding an already-held parent via a reply ts succeeds even at TOOL_BIND_MAX.
    for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs)
    getConversationTable().bind('C9', PARENT, MINE, 'tool')
    for (let i = 1; i < TOOL_BIND_MAX; i++) getConversationTable().bind('C9', `${1000 + i}.000001`, MINE, 'tool')
    expect(await bindConversation({ threadId: MINE }, `slack:C9:${REPLY}`)).toContain(`slack:C9:${PARENT}`)
    expect(getConversationTable().get('C9', REPLY)).toBeUndefined()

    // 5. Table full check uses parent: binding a new parent via a reply ts fails when table is full.
    configure(TOML, 1)
    for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs)
    getConversationTable().bind('C9', '2000.000001', OTHER, 'tool')
    await expect(bindConversation({ threadId: MINE }, `slack:C9:${REPLY}`)).rejects.toThrow('conversation table is full')
  })

  test('app fallback + reply resolution combines cleanly without false app-switch text on default', async () => {
    configure(TWO_APPS_TOML)
    slackRuntimeDeps.readThread = (async (_ch: string, ts: string, app = 'default') => {
      if (app === 'default') throw new Error('An API error occurred: not_in_channel')
      return { via: 'user', root: ts === REPLY ? PARENT : ts }
    }) as any
    const out = await bindConversation({ threadId: MINE }, `slack:C9:${REPLY}`)
    expect(out).toContain('Bound through desk, read as the operator')
    expect(out).toContain(REPLY)
    expect(out).toContain(`slack:desk:C9:${PARENT}`)
    expect(getConversationTable().get('C9', PARENT, 'desk')?.specialist).toBe(MINE)
    expect(getConversationTable().get('C9', REPLY, 'desk')).toBeUndefined()
  })

  test('when Slack cannot be asked, keeps "not checked" and warns that a reply ts would hear nothing', async () => {
    slackRuntimeDeps.readThread = async () => null
    const out = await bindConversation({ threadId: MINE }, `slack:C9:${REPLY}`)
    expect(out).toContain("not checked: Slack isn't connected")
    expect(out).toContain('reply')
    expect(out).toContain('hear nothing')
  })

  test('bind_conversation with target (router and main) resolves a reply ts to its parent', async () => {
    getConversationTable().bind('C9', PARENT, 'slack-router', 'cli')
    const out = await bindConversation({ threadId: ROUTER_THREAD }, `slack:C9:${REPLY}`, { target: 'sw-ledger', why: 'owns ledger' })
    expect(out).toContain(REPLY)
    expect(out).toContain(`slack:C9:${PARENT} → ${LEDGER}`)
    expect(getConversationTable().get('C9', PARENT)?.specialist).toBe(LEDGER)
    expect(getConversationTable().get('C9', REPLY)).toBeUndefined()
    expect(sentThreads.some(s => s.startsWith(`${LEDGER}|`) && s.includes(PARENT.replace('.', '')))).toBe(true)

    getConversationTable().bind('C9', PARENT, 'main', 'cli')
    const mainOut = await bindConversation(undefined, `slack:C9:${REPLY}`, { target: 'sw-other', why: 'main hands off', callerSessionId: 'main' })
    expect(mainOut).toContain(`slack:C9:${PARENT} → ${OTHER}`)
    expect(getConversationTable().get('C9', PARENT)?.specialist).toBe(OTHER)
  })

  test('hydra conversations bind (operatorBind) resolves a reply ts to its parent and enforces hosted on parent', async () => {
    const out = await operatorBind(`slack:C9:${REPLY}`, `specialist:${FOOD}`)
    expect(out).toContain(REPLY)
    expect(out).toContain(`slack:C9:${PARENT} → ${FOOD}`)
    expect(getConversationTable().get('C9', PARENT)?.specialist).toBe(FOOD)
    expect(getConversationTable().get('C9', REPLY)).toBeUndefined()

    live('sw-host', `C9:${PARENT}`)
    registry.setThread(`C9:${PARENT}`, 'sw-host')
    await expect(operatorBind(`slack:C9:${REPLY}`, `specialist:${FOOD}`)).rejects.toThrow(`slack:C9:${PARENT} is a hydra session's own thread`)
  })

  test('operatorBind when offline or Slack read fails notes unchecked on new binds, skips Slack on DM TOP_LEVEL, and stays quiet on moves', async () => {
    let readCalls = 0
    slackRuntimeDeps.readThread = async () => { readCalls++; return null }
    // DM top-level never touches Slack.
    expect(await operatorBind('slack:D0DM00001', 'main')).toBe('slack:D0DM00001 → main')
    expect(readCalls).toBe(0)

    // New thread bind offline: warns unchecked and that a reply ts would hear nothing.
    const fresh = await operatorBind(`slack:C9:${REPLY}`, `specialist:${FOOD}`)
    expect(fresh).toContain("not checked: Slack isn't connected")
    expect(fresh).toContain("a reply's ts wasn't resolved and will hear nothing")

    // Moving an already-open thread offline still asks Slack (so coming back online resolves stale replies), without appending unchecked warning.
    readCalls = 0
    expect(await operatorBind(`slack:C9:${REPLY}`, 'main')).toBe(`slack:C9:${REPLY} → main`)
    expect(readCalls).toBe(1)

    // rootVerified (used by hydra deliver --bind after postOnce verified the root) skips Slack read.
    readCalls = 0
    expect(await operatorBind('slack:C9:1793732226.000001', 'main', undefined, 'operator', 'cli', true)).toBe('slack:C9:1793732226.000001 → main')
    expect(readCalls).toBe(0)

    // Slack error on a new operatorBind falls back to unchecked with the reason.
    slackRuntimeDeps.readThread = async () => { throw new Error('An API error occurred: not_in_channel') }
    const errOut = await operatorBind('slack:C9:1793732225.000001', `specialist:${FOOD}`)
    expect(errOut).toContain('not checked: An API error occurred: not_in_channel')
    expect(errOut).toContain("a reply's ts wasn't resolved and will hear nothing")
  })

  test('bind_conversation with target: offline reply error notes unchecked, and ROUTER_BIND_MAX checks parent', async () => {
    slackRuntimeDeps.readThread = async () => null
    await expect(bindConversation({ threadId: ROUTER_THREAD }, `slack:C9:${REPLY}`, { target: 'sw-ledger', why: 'x' }))
      .rejects.toThrow("not checked: Slack isn't connected; a reply's ts could not be resolved to its parent thread")

    // Re-handing an already-router-held parent via its reply ts succeeds even when ROUTER_BIND_MAX are held.
    slackRuntimeDeps.readThread = async (_c, ts) => ({ via: 'bot', root: ts === REPLY ? PARENT : ts })
    getConversationTable().bind('C9', PARENT, 'slack-router', 'router')
    for (let i = 1; i < ROUTER_BIND_MAX; i++) getConversationTable().bind('C9', `${3000 + i}.000001`, OTHER, 'router')
    const out = await bindConversation({ threadId: ROUTER_THREAD }, `slack:C9:${REPLY}`, { target: 'sw-ledger', why: 're-route' })
    expect(out).toContain(`slack:C9:${PARENT} → ${LEDGER}`)
  })

  test('parentTsOf and readThreadFromApi handle all Slack conversations.replies response shapes', async () => {
    // Shape 1: single reply message (Slack returns only the reply with thread_ts pointing to parent)
    expect(parentTsOf([{ ts: REPLY, thread_ts: PARENT }])).toBe(PARENT)
    // Shape 2: parent first followed by reply
    expect(parentTsOf([{ ts: PARENT, thread_ts: PARENT }, { ts: REPLY, thread_ts: PARENT }])).toBe(PARENT)
    // Shape 3: unthreaded top-level message (no thread_ts, or empty thread_ts)
    expect(parentTsOf([{ ts: PARENT }])).toBe(PARENT)
    expect(parentTsOf([{ ts: PARENT, thread_ts: '' }])).toBe(PARENT)
    // Shape 4: short fractional digits normalized to 6 digits
    expect(parentTsOf([{ ts: '1.2', thread_ts: '1.1' }])).toBe('1.100000')
    // Shape 5: empty or missing ts
    expect(parentTsOf([])).toBeUndefined()
    expect(parentTsOf([{}])).toBeUndefined()

    // readThreadFromApi: disconnected -> null
    expect(await readThreadFromApi(null, 'C9', REPLY, 50)).toBeNull()

    // readThreadFromApi: single reply via user token -> { via: 'user', root: PARENT }
    const fakeApi = (res: Awaited<ReturnType<SlackApi['replies']>>): SlackApi => ({
      history: async () => ({ messages: [] }),
      replies: async () => res,
    })
    expect(await readThreadFromApi(fakeApi({ messages: [{ ts: REPLY, thread_ts: PARENT }], via: 'user' }), 'C9', REPLY, 50))
      .toEqual({ via: 'user', root: PARENT })
    expect(await readThreadFromApi(fakeApi({ messages: [{ ts: PARENT, thread_ts: PARENT }] }), 'C9', PARENT, 50))
      .toEqual({ via: 'bot', root: PARENT })
    // readThreadFromApi: empty messages keeps the given ts (matches main; does not add a refusal)
    expect(await readThreadFromApi(fakeApi({ messages: [] }), 'C9', PARENT, 50))
      .toEqual({ via: 'bot', root: PARENT })

    // readThreadFromApi: timeout -> null
    const slowApi: SlackApi = {
      history: async () => ({ messages: [] }),
      replies: () => new Promise(() => {}),
    }
    expect(await readThreadFromApi(slowApi, 'C9', REPLY, 15)).toBeNull()
  })

  test('already-stored reply row: CLI and target re-bind resolve to parent once Slack is online, and drop stale reply row', async () => {
    // 1. CLI offline bind stored a reply row; repeating once Slack is online resolves to parent and drops the stale reply row.
    slackRuntimeDeps.readThread = async () => null
    await operatorBind(`slack:C9:${REPLY}`, `specialist:${FOOD}`)
    expect(getConversationTable().get('C9', REPLY)?.specialist).toBe(FOOD)

    slackRuntimeDeps.readThread = async (_c, ts) => ({ via: 'bot', root: ts === REPLY ? PARENT : ts })
    const out = await operatorBind(`slack:C9:${REPLY}`, `specialist:${FOOD}`)
    expect(out).toContain(REPLY)
    expect(out).toContain(`slack:C9:${PARENT} → ${FOOD}`)
    expect(getConversationTable().get('C9', PARENT)?.specialist).toBe(FOOD)
    expect(getConversationTable().get('C9', REPLY)).toBeUndefined()

    // 2. Target path (router) with a stale reply row already stored (and parent open on router): resolves to parent, does not re-bind reply.
    for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs)
    getConversationTable().bind('C9', REPLY, 'slack-router', 'cli')
    getConversationTable().bind('C9', PARENT, 'slack-router', 'cli')
    const routed = await bindConversation({ threadId: ROUTER_THREAD }, `slack:C9:${REPLY}`, { target: 'sw-ledger', why: 'owns ledger' })
    expect(routed).toContain(`slack:C9:${PARENT} → ${LEDGER}`)
    expect(getConversationTable().get('C9', PARENT)?.specialist).toBe(LEDGER)
    expect(getConversationTable().get('C9', REPLY)).toBeUndefined()

    // 3. Target path with ONLY a stale reply row (parent not open): must refuse rather than re-binding the dead reply row.
    for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs)
    getConversationTable().bind('C9', REPLY, 'slack-router', 'cli')
    await expect(bindConversation({ threadId: ROUTER_THREAD }, `slack:C9:${REPLY}`, { target: 'sw-ledger', why: 'owns ledger' }))
      .rejects.toThrow(`slack:C9:${PARENT} is not an open conversation`)
  })

  test('self-bind drops the caller\'s own stale reply row so it does not keep a slot toward TOOL_BIND_MAX', async () => {
    // Session is at TOOL_BIND_MAX (10), with one of the 10 rows being a stale reply row.
    getConversationTable().bind('C9', REPLY, MINE, 'tool')
    for (let i = 1; i < TOOL_BIND_MAX; i++) getConversationTable().bind('C9', `${4000 + i}.000001`, MINE, 'tool')
    const out = await bindConversation({ threadId: MINE }, `slack:C9:${REPLY}`)
    expect(out).toContain(`slack:C9:${PARENT}`)
    expect(getConversationTable().get('C9', PARENT)?.specialist).toBe(MINE)
    expect(getConversationTable().get('C9', REPLY)).toBeUndefined()
  })

  test('bind_conversation with target validates the target session before calling Slack', async () => {
    let readCalls = 0
    slackRuntimeDeps.readThread = async (_c, ts) => { readCalls++; return { via: 'bot', root: ts } }
    await expect(bindConversation({ threadId: ROUTER_THREAD }, `slack:C9:${REPLY}`, { target: 'no-such-session', why: 'test' }))
      .rejects.toThrow('no live session "no-such-session"')
    expect(readCalls).toBe(0)
  })
})
