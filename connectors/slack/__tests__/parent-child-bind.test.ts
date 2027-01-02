// PR 2: a session above another's thread (`isAboveThread`) can release (`unbind_conversation`)
// or move (`bind_conversation`, to itself or to another session it is also above, with `why`)
// a Slack thread bound to that child's session thread.
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, gateway } from '../../../infra/config.js'
import { registry, threadRegistry } from '../../../sessions/registry.js'
import { isAboveThreadByParent, repointChildren } from '../../../sessions/lineage.js'
import { transport } from '../../../sessions/bridge-transport.js'
import { noteDeclaredRestrictions } from '../../../sessions/tool-surface.js'
import { registerProtocol, _resetForTesting as resetProtocols } from '../../../sessions/protocol-registry.js'
import { setSpecialistThread, _reloadSpecialists } from '../../../sessions/specialists.js'
import { _setHydraConfigForTesting } from '../../../infra/hydra-config.js'
import { executeTool } from '../../../app/bridge-dispatch.js'
import { disownSession } from '../../../app/disown.js'
import {
  bindConversation,
  unbindConversation,
  operatorUnbind,
  startConversationTable,
  stopConversationTable,
  getConversationTable,
  slackRuntimeDeps,
  TOOL_BIND_MAX,
  bindSlackDelivery,
} from '../runtime.js'
import { emit } from '../../../infra/event-bus.js'
import * as slackTargets from '../../../app/targets.js'
import { BASE, hydra, view } from './slack-config.js'

bindSlackDelivery(slackTargets)
process.stderr.write = (() => true) as any

const FOOD = 'food-t'
const FOOD_THREAD = 'food-thread-1'
const ROUTER_THREAD = '1552619225032425001'
const PARENT_THREAD = '1552619225032425100'
const CHILD_A_THREAD = '1552619225032425101'
const CHILD_B_THREAD = '1552619225032425102'
const GRANDCHILD_THREAD = '1552619225032425103'
const UNRELATED_THREAD = '1552619225032425104'
const ENDED_CHILD_THREAD = '1552619225032425105'
const FOOD_REAL_THREAD = '1552619225032425107'
const CONV = 'slack:C9:1793732224.093001'

const TOML = `${BASE.replace(
  'socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"',
  'socket_token_env = "SLOPBOT_SLACK_APP_TOKEN"\noperator_token_env = "HYDRA_SLACK_USER_TOKEN"\nrouter = "specialist:slack-router"',
)}
[slack.apps.sales]
bot_token_env = "SALES_SLACK_BOT_TOKEN"
socket_token_env = "SALES_SLACK_APP_TOKEN"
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

const realView = slackRuntimeDeps.view
const realRead = slackRuntimeDeps.readThread
const realSend = gateway.send
const realPost = slackRuntimeDeps.post
const realWake = slackRuntimeDeps.wake
const sentThreads: { to: string; text: string }[] = []
const slackPosts: string[] = []
const wokeApps: string[][] = []
const createdIds: string[] = []
const createdThreads: string[] = []

function live(
  id: string,
  threadId: string,
  opts: { parentId?: string; spawnerThreadId?: string; sessionType?: 'thread_owner' | 'thread_guest'; policy?: Record<string, unknown> } = {},
) {
  createdIds.push(id)
  createdThreads.push(threadId)
  transport.bridges.set(id, {} as any)
  registry.set(id, {
    sessionId: id,
    tmuxName: id,
    threadId,
    threadUrl: `https://chat.example/t/${threadId}`,
    sessionType: opts.sessionType ?? 'thread_owner',
    engine: 'claude',
    createdAt: Date.now(),
    ...(opts.parentId && { parentId: opts.parentId }),
    ...(opts.policy && { policy: opts.policy }),
  } as any)
  if ((opts.sessionType ?? 'thread_owner') === 'thread_owner') {
    registry.setThread(threadId, id)
  }
  threadRegistry.set(threadId, {
    threadId,
    threadUrl: `https://chat.example/t/${threadId}`,
    sessionHistory: [{
      sessionId: id,
      tmuxName: id,
      createdAt: Date.now(),
      ...(opts.parentId && { parentId: opts.parentId }),
      ...(opts.spawnerThreadId && { spawnerThreadId: opts.spawnerThreadId }),
    }],
  } as any)
}

function ended(id: string, threadId: string, parentId: string, spawnerThreadId: string) {
  createdThreads.push(threadId)
  threadRegistry.set(threadId, {
    threadId,
    threadUrl: `https://chat.example/t/${threadId}`,
    sessionHistory: [{
      sessionId: id,
      tmuxName: id,
      createdAt: Date.now() - 60_000,
      endedAt: Date.now() - 10_000,
      parentId,
      spawnerThreadId,
    }],
  } as any)
}

beforeEach(() => {
  sentThreads.length = 0
  slackPosts.length = 0
  wokeApps.length = 0
  _setHydraConfigForTesting(hydra(TOML))
  const v = view(TOML, { maxConversations: 30 })
  slackRuntimeDeps.view = () => v
  slackRuntimeDeps.readThread = async (_c, ts) => ({ via: 'bot', root: ts })
  slackRuntimeDeps.post = async (c, t, text) => { slackPosts.push(`${c}|${t ?? '-'}|${text}`); return '99.000001' }
  slackRuntimeDeps.wake = (apps?: string[]) => { wokeApps.push(apps ?? []) }
  ;(gateway as any).send = async (to: string, text: string) => { sentThreads.push({ to, text }); return { id: '1', channelId: to } }

  setSpecialistThread(FOOD, FOOD_THREAD)
  setSpecialistThread('slack-router', ROUTER_THREAD)
  live('parent', PARENT_THREAD)
  live('child-a', CHILD_A_THREAD, { parentId: 'parent', spawnerThreadId: PARENT_THREAD })
  live('child-b', CHILD_B_THREAD, { parentId: 'parent', spawnerThreadId: PARENT_THREAD })
  live('grandchild', GRANDCHILD_THREAD, { parentId: 'child-a', spawnerThreadId: CHILD_A_THREAD })
  live('unrelated', UNRELATED_THREAD)
  ended('ended-child', ENDED_CHILD_THREAD, 'parent', PARENT_THREAD)
  live('food-sess', FOOD_THREAD)
  live('slack-router', ROUTER_THREAD)
})

afterEach(() => {
  for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs, e.app)
  for (const id of createdIds.splice(0)) {
    registry.delete(id)
    transport.bridges.delete(id)
  }
  for (const t of createdThreads.splice(0)) {
    registry.deleteThread(t)
    threadRegistry.delete(t)
  }
  resetProtocols()
  slackRuntimeDeps.view = realView
  slackRuntimeDeps.readThread = realRead
  slackRuntimeDeps.post = realPost
  slackRuntimeDeps.wake = realWake
  ;(gateway as any).send = realSend
  _setHydraConfigForTesting(undefined)
  rmSync(join(STATE_DIR, 'specialist-threads.json'), { force: true })
  rmSync(join(STATE_DIR, 'slack-watches.json'), { force: true })
  _reloadSpecialists()
})

describe('PR 2: a session above another can release or move its Slack thread', () => {
  test('parent unbinds a live child thread: drops owed messages, says how many, notifies child in its thread, posts nothing in Slack', async () => {
    const entry = getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')!
    entry.owed = ['1793732224.093010', '1793732224.093020']

    const out = await unbindConversation(registry.get('parent'), CONV, 'child finished')
    expect(out).toContain(`${CONV} is unbound`)
    expect(out).toContain('2 messages it still owed were dropped')
    expect(getConversationTable().get('C9', '1793732224.093001')).toBeUndefined()
    expect(slackPosts).toEqual([])
    const notice = sentThreads.find(m => m.to === CHILD_A_THREAD)
    expect(notice?.text).toContain('parent')
    expect(notice?.text).toContain('child finished')
    expect(notice?.text).toContain('2 owed')
  })

  test('parent unbinds an ended child thread and a grandchild thread', async () => {
    getConversationTable().bind('C9', '1793732224.093001', ENDED_CHILD_THREAD, 'tool')
    const outEnded = await unbindConversation(registry.get('parent'), CONV)
    expect(outEnded).toContain(`${CONV} is unbound`)
    expect(getConversationTable().get('C9', '1793732224.093001')).toBeUndefined()

    getConversationTable().bind('C9', '1793732224.093001', GRANDCHILD_THREAD, 'tool')
    const outGrand = await unbindConversation(registry.get('parent'), CONV)
    expect(outGrand).toContain(`${CONV} is unbound`)
    expect(getConversationTable().get('C9', '1793732224.093001')).toBeUndefined()
  })

  test('parent moves a child thread to itself (with why, via no target or target=self): carries owed messages, notifies child, nothing in Slack', async () => {
    const entry = getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')!
    entry.owed = ['1793732224.093010']

    const out = await bindConversation(registry.get('parent'), CONV, { why: 'taking over after child wrapped' })
    expect(out).toContain(CONV)
    expect(getConversationTable().get('C9', '1793732224.093001')?.specialist).toBe(PARENT_THREAD)
    expect(getConversationTable().get('C9', '1793732224.093001')?.owed).toEqual(['1793732224.093010'])
    expect(wokeApps.length).toBeGreaterThan(0)
    expect(slackPosts).toEqual([])
    const notice = sentThreads.find(m => m.to === CHILD_A_THREAD)
    expect(notice?.text).toContain('parent')
    expect(notice?.text).toContain('taking over after child wrapped')

    // Also via target=self
    getConversationTable().bind('C9', '1793732224.093002', CHILD_A_THREAD, 'tool')
    const outTargetSelf = await bindConversation(registry.get('parent'), 'slack:C9:1793732224.093002', { target: 'parent', why: 'reclaiming' })
    expect(outTargetSelf).toContain(`slack:C9:1793732224.093002 → ${PARENT_THREAD}`)
    expect(getConversationTable().get('C9', '1793732224.093002')?.specialist).toBe(PARENT_THREAD)
  })

  test('parent moves a child thread to another child it is also above: carries owed messages, notifies both threads, nothing in Slack', async () => {
    const entry = getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')!
    entry.owed = ['1793732224.093010', '1793732224.093020']

    const out = await bindConversation(registry.get('parent'), CONV, { target: 'child-b', why: 'child-b owns follow-up' })
    expect(out).toContain(`${CONV} → ${CHILD_B_THREAD}`)
    expect(getConversationTable().get('C9', '1793732224.093001')?.specialist).toBe(CHILD_B_THREAD)
    expect(getConversationTable().get('C9', '1793732224.093001')?.owed).toEqual(['1793732224.093010', '1793732224.093020'])
    expect(slackPosts).toEqual([])
    expect(sentThreads.some(m => m.to === CHILD_A_THREAD && m.text.includes('parent') && m.text.includes('child-b') && m.text.includes('child-b owns follow-up'))).toBe(true)
    expect(sentThreads.some(m => m.to === CHILD_B_THREAD && m.text.includes('child-b owns follow-up'))).toBe(true)
  })

  test('parent moving to an unrelated session (not above target) or without why is refused', async () => {
    getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')
    await expect(bindConversation(registry.get('parent'), CONV, { target: 'unrelated', why: 'handoff' }))
      .rejects.toThrow('not above')
    await expect(bindConversation(registry.get('parent'), CONV))
      .rejects.toThrow('why')
    await expect(bindConversation(registry.get('parent'), CONV, { target: 'child-b' }))
      .rejects.toThrow('why is required')
    expect(getConversationTable().get('C9', '1793732224.093001')?.specialist).toBe(CHILD_A_THREAD)
  })

  test('specialist binding stays operator-only; unrelated, sibling, child, restricted, write-confined, protocol, guest, and disowned callers are refused', async () => {
    // Specialist binding cannot be released or moved by parent
    getConversationTable().bind('C1', '1793732224.093001', FOOD, 'tool')
    await expect(unbindConversation(registry.get('parent'), 'slack:C1:1793732224.093001')).rejects.toThrow(`is bound to ${FOOD}`)
    await expect(bindConversation(registry.get('parent'), 'slack:C1:1793732224.093001', { target: 'child-b', why: 'no' })).rejects.toThrow('only main and the router')

    // Child's thread binding: refused for unrelated, sibling, child-of-holder
    getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')
    await expect(unbindConversation(registry.get('unrelated'), CONV)).rejects.toThrow()
    await expect(unbindConversation(registry.get('child-b'), CONV)).rejects.toThrow()
    await expect(unbindConversation(registry.get('grandchild'), CONV)).rejects.toThrow()
    await expect(bindConversation(registry.get('unrelated'), CONV, { target: 'unrelated', why: 'no' })).rejects.toThrow()
    await expect(bindConversation(registry.get('child-b'), CONV, { why: 'no' })).rejects.toThrow()

    // Restricted caller (declared) refused
    live('parent-restricted', '1552619225032425190')
    live('child-of-r', '1552619225032425191', { parentId: 'parent-restricted', spawnerThreadId: '1552619225032425190' })
    getConversationTable().bind('C9', '1793732224.093091', '1552619225032425191', 'tool')
    noteDeclaredRestrictions('parent-restricted', { restricted: true })
    await expect(unbindConversation(registry.get('parent-restricted'), 'slack:C9:1793732224.093091')).rejects.toThrow()
    await expect(bindConversation(registry.get('parent-restricted'), 'slack:C9:1793732224.093091', { target: 'child-of-r', why: 'no' })).rejects.toThrow()

    // Write-confined caller refused
    live('parent-confined', '1552619225032425192')
    live('child-of-c', '1552619225032425193', { parentId: 'parent-confined', spawnerThreadId: '1552619225032425192' })
    getConversationTable().bind('C9', '1793732224.093092', '1552619225032425193', 'tool')
    noteDeclaredRestrictions('parent-confined', { writeConfined: true })
    await expect(unbindConversation(registry.get('parent-confined'), 'slack:C9:1793732224.093092')).rejects.toThrow()
    await expect(bindConversation(registry.get('parent-confined'), 'slack:C9:1793732224.093092', { why: 'no' })).rejects.toThrow()

    // Guest in parent's thread refused
    live('parent-guest', PARENT_THREAD, { sessionType: 'thread_guest' })
    await expect(unbindConversation(registry.get('parent-guest'), CONV)).rejects.toThrow()
    await expect(bindConversation(registry.get('parent-guest'), CONV, { target: 'child-b', why: 'no' })).rejects.toThrow()

    // Protocol participant refused
    registerProtocol('test-proto', { isParticipant: (id: string) => id === 'parent' } as any)
    await expect(unbindConversation(registry.get('parent'), CONV)).rejects.toThrow()
    await expect(bindConversation(registry.get('parent'), CONV, { target: 'child-b', why: 'no' })).rejects.toThrow()
    resetProtocols()

    // Disowned child refused
    disownSession(registry.get('child-a')!, 'parent')
    await expect(unbindConversation(registry.get('parent'), CONV)).rejects.toThrow()
    await expect(bindConversation(registry.get('parent'), CONV, { why: 'no' })).rejects.toThrow()
  })

  test('bridge tools bind_conversation and unbind_conversation reach parent move and release', async () => {
    getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')
    const moved = await executeTool('bind_conversation', { conversation: CONV, target: 'child-b', why: 'handoff' }, 'parent')
    expect(moved.isError).toBeUndefined()
    expect(getConversationTable().get('C9', '1793732224.093001')?.specialist).toBe(CHILD_B_THREAD)

    const released = await executeTool('unbind_conversation', { conversation: CONV, why: 'done' }, 'parent')
    expect(released.isError).toBeUndefined()
    expect(getConversationTable().get('C9', '1793732224.093001')).toBeUndefined()
  })

  test('destination TOOL_BIND_MAX is respected when moving a child thread', async () => {
    for (let i = 1; i <= TOOL_BIND_MAX; i++) getConversationTable().bind('C9', `${5000 + i}.000001`, CHILD_B_THREAD, 'tool')
    getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')
    await expect(bindConversation(registry.get('parent'), CONV, { target: 'child-b', why: 'full' }))
      .rejects.toThrow(`already holds ${TOOL_BIND_MAX} conversations`)
    expect(getConversationTable().get('C9', '1793732224.093001')?.specialist).toBe(CHILD_A_THREAD)
  })

  test('specialist parent can release or move its child thread to another plain child, but cannot move a child thread onto its own specialist thread', async () => {
    setSpecialistThread(FOOD, FOOD_REAL_THREAD)
    live('food-real', FOOD_REAL_THREAD)
    live('food-child-1', '1552619225032425150', { parentId: 'food-real', spawnerThreadId: FOOD_REAL_THREAD })
    live('food-child-2', '1552619225032425151', { parentId: 'food-real', spawnerThreadId: FOOD_REAL_THREAD })
    getConversationTable().bind('C9', '1793732224.093001', '1552619225032425150', 'tool')

    // Refused moving onto specialist's raw thread (would create an un-replyable, un-unbindable binding)
    await expect(bindConversation(registry.get('food-real'), CONV, { why: 'take' }))
      .rejects.toThrow('specialist session')
    await expect(bindConversation(registry.get('food-real'), CONV, { target: 'food-real', why: 'take' }))
      .rejects.toThrow('specialist session')
    expect(getConversationTable().get('C9', '1793732224.093001')?.specialist).toBe('1552619225032425150')

    // Moving to another plain child works, and releasing works
    await bindConversation(registry.get('food-real'), CONV, { target: 'food-child-2', why: 'handoff' })
    expect(getConversationTable().get('C9', '1793732224.093001')?.specialist).toBe('1552619225032425151')
    expect(await unbindConversation(registry.get('food-real'), CONV, 'done')).toContain('is unbound')
    expect(getConversationTable().get('C9', '1793732224.093001')).toBeUndefined()
  })

  test('handed-off parent keeps authority over live and ended children via repointChildren; rejected destinations are refused', async () => {
    // Handed-off parent calls repointChildren (as real handoff/recovery does) and keeps authority over ENDED_CHILD_THREAD
    const oldParent = registry.get('parent')!
    const prevHist = threadRegistry.get(PARENT_THREAD)!.sessionHistory
    ;(prevHist[0] as any).endedAt = Date.now() - 1000
    live('parent-v2', PARENT_THREAD)
    const v2Entry = threadRegistry.get(PARENT_THREAD)!.sessionHistory[0]!
    ;(v2Entry as any).originType = 'handoff'
    ;(registry.get('parent-v2') as any).originType = 'handoff'
    threadRegistry.get(PARENT_THREAD)!.sessionHistory = [prevHist[0]!, v2Entry]
    repointChildren(oldParent, 'parent-v2')
    getConversationTable().bind('C9', '1793732224.093001', ENDED_CHILD_THREAD, 'tool')
    await bindConversation(registry.get('parent-v2'), CONV, { target: 'parent-v2', why: 'reclaim after handoff' })
    expect(getConversationTable().get('C9', '1793732224.093001')?.specialist).toBe(PARENT_THREAD)

    // Rejected destinations: ended, restricted, write-confined, guest, router (and main/router also refuse record write-confined)
    getConversationTable().bind('C9', '1793732224.093002', CHILD_A_THREAD, 'tool')
    live('child-restricted', '1552619225032425160', { parentId: 'parent-v2', spawnerThreadId: PARENT_THREAD, policy: { restricted: true } })
    live('child-confined', '1552619225032425161', { parentId: 'parent-v2', spawnerThreadId: PARENT_THREAD, policy: { restricted: false, canOnlyWriteTo: ['/tmp/x'] } })
    live('child-guest', CHILD_B_THREAD, { parentId: 'parent-v2', spawnerThreadId: PARENT_THREAD, sessionType: 'thread_guest' })
    for (const bad of ['ended-child', 'child-restricted', 'child-confined', 'child-guest', 'slack-router']) {
      await expect(bindConversation(registry.get('parent-v2'), 'slack:C9:1793732224.093002', { target: bad, why: 'nope' })).rejects.toThrow()
    }
    expect(getConversationTable().get('C9', '1793732224.093002')?.specialist).toBe(CHILD_A_THREAD)

    // Review #3: main and router also refuse a record write-confined destination
    getConversationTable().bind('C9', '1793732224.093003', 'main', 'cli')
    await expect(bindConversation(undefined, 'slack:C9:1793732224.093003', { target: 'child-confined', why: 'no', callerSessionId: 'main' }))
      .rejects.toThrow('restricted, write-confined or guest')
    getConversationTable().bind('C9', '1793732224.093004', 'slack-router', 'cli')
    await expect(bindConversation(registry.get('slack-router'), 'slack:C9:1793732224.093004', { target: 'child-confined', why: 'no' }))
      .rejects.toThrow('restricted, write-confined or guest')
  })

  test('review #1 (blocker): a message queued behind a slow delivery goes to the new holder once after a move, and to nobody after a release', async () => {
    const tick = (ms = 10) => new Promise(r => setTimeout(r, ms))
    const delivered: string[] = []
    let releaseGate!: () => void
    let gate: Promise<void> | undefined
    bindSlackDelivery({
      deliverToTarget: async (target: any, msg: string) => {
        if (msg.startsWith('[system]')) return { ok: true, status: 'delivered', sessionId: 'x', sessionName: 'x', threadId: 'x', revived: false } as any
        if (gate) await gate
        delivered.push('to' in target ? target.to : 'other')
        return { ok: true, status: 'delivered', sessionId: 'x', sessionName: 'x', threadId: 'x', revived: false } as any
      },
      conversationSessionRunning: () => false,
      placesFree: () => 5,
    })
    try {
      // 1. Move while queued behind a slow delivery on another thread
      const w = getConversationTable()
      w.bind('C9', '1793732000.000001', UNRELATED_THREAD, 'tool')
      w.bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')
      gate = new Promise(r => { releaseGate = r })
      w.handle({ channel: 'C9', ts: '1793732000.000002', threadTs: '1793732000.000001', user: 'UOWNER', text: 'slow' } as any)
      const f0 = w.flush(); await tick()
      w.handle({ channel: 'C9', ts: '1793732224.093010', threadTs: '1793732224.093001', user: 'UOWNER', text: 'for child-a before move' } as any)
      const f1 = w.flush(); await tick()

      await bindConversation(registry.get('parent'), CONV, { why: 'taking over while queued' })
      releaseGate(); gate = undefined
      await Promise.all([f0, f1]); await w.flush()
      // Unrelated got its slow message; PARENT_THREAD (new holder) got the moved message once; CHILD_A_THREAD got nothing.
      expect(delivered).toEqual([UNRELATED_THREAD, PARENT_THREAD])
      expect(w.get('C9', '1793732224.093001')?.owed).toBeUndefined()

      // 2. Release while queued behind a slow delivery on another thread
      delivered.length = 0
      for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
      w.bind('C9', '1793732000.000001', UNRELATED_THREAD, 'tool')
      w.bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')
      gate = new Promise(r => { releaseGate = r })
      w.handle({ channel: 'C9', ts: '1793732000.000003', threadTs: '1793732000.000001', user: 'UOWNER', text: 'slow 2' } as any)
      const g0 = w.flush(); await tick()
      w.handle({ channel: 'C9', ts: '1793732224.093011', threadTs: '1793732224.093001', user: 'UOWNER', text: 'for child-a before release' } as any)
      const g1 = w.flush(); await tick()

      const unbindOut = await unbindConversation(registry.get('parent'), CONV, 'dropping while queued')
      expect(unbindOut).toContain('1 message it still owed were dropped')
      releaseGate(); gate = undefined
      await Promise.all([g0, g1]); await w.flush()
      // Only UNRELATED_THREAD got its slow message; nobody received the released conversation's message.
      expect(delivered).toEqual([UNRELATED_THREAD])
    } finally {
      bindSlackDelivery(slackTargets)
    }
  })

  test('review #2 & round 2 #4: unrelated session in ended parent thread (and reused intermediate thread) is NOT above old children/grandchildren; repointChildren grants authority on handoff and resurrect', async () => {
    const oldParent = registry.get('parent')!
    const parentHist = threadRegistry.get(PARENT_THREAD)!.sessionHistory
    ;(parentHist[0] as any).endedAt = Date.now() - 5000
    registry.delete('parent')
    // Unrelated newcomer spawned in PARENT_THREAD (no repointChildren)
    live('newcomer', PARENT_THREAD)
    const newcomerEntry = threadRegistry.get(PARENT_THREAD)!.sessionHistory[0]!
    ;(newcomerEntry as any).originType = 'spawn'
    threadRegistry.get(PARENT_THREAD)!.sessionHistory = [parentHist[0]!, newcomerEntry]

    getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')
    await expect(unbindConversation(registry.get('newcomer'), CONV)).rejects.toThrow()
    await expect(bindConversation(registry.get('newcomer'), CONV, { why: 'not mine' })).rejects.toThrow()

    // Probe 5: even if an intermediate thread (CHILD_A_THREAD) is reused by newcomer's own child, newcomer is NOT above old GRANDCHILD_THREAD
    const caHist = threadRegistry.get(CHILD_A_THREAD)!.sessionHistory[0]! as any
    caHist.endedAt = Date.now() - 3000
    registry.delete('child-a')
    registry.deleteThread(CHILD_A_THREAD)
    threadRegistry.get(CHILD_A_THREAD)!.sessionHistory = [
      caHist,
      { sessionId: 'n-kid', tmuxName: 'n-kid', originType: 'spawn', createdAt: Date.now() - 2000, endedAt: Date.now() - 1000, parentId: 'newcomer', spawnerThreadId: PARENT_THREAD } as any,
    ]
    getConversationTable().bind('C9', '1793732224.093002', GRANDCHILD_THREAD, 'tool')
    expect(isAboveThreadByParent(registry.get('newcomer')!, GRANDCHILD_THREAD)).toBe(false)
    await expect(unbindConversation(registry.get('newcomer'), 'slack:C9:1793732224.093002')).rejects.toThrow()

    // Probe 9: real repointChildren on handoff and resurrect moves live and ended children to the successor
    for (const origin of ['handoff', 'resurrect'] as const) {
      const prev = origin === 'handoff' ? oldParent : registry.get('p-handoff')!
      const id = `p-${origin}`
      const ph = threadRegistry.get(PARENT_THREAD)!.sessionHistory
      ;(ph.at(-1) as any).endedAt = Date.now()
      registry.delete(prev.sessionId)
      live(id, PARENT_THREAD)
      const ne = threadRegistry.get(PARENT_THREAD)!.sessionHistory[0]! as any
      ne.originType = origin
      ;(registry.get(id) as any).originType = origin
      threadRegistry.get(PARENT_THREAD)!.sessionHistory = [...ph, ne]

      const check = () => [CHILD_B_THREAD, GRANDCHILD_THREAD, ENDED_CHILD_THREAD].map(t => isAboveThreadByParent(registry.get(id)!, t))
      expect(check()).toEqual([false, false, false])
      repointChildren(prev, id)
      expect(check()).toEqual([true, true, true])
    }
    await bindConversation(registry.get('p-resurrect'), 'slack:C9:1793732224.093002', { why: 'successor takes over' })
    expect(getConversationTable().get('C9', '1793732224.093002')?.specialist).toBe(PARENT_THREAD)
  })

  test('review #4: a move updates binding, alerts the old holder, and wakes owed messages before destination notice resolves', async () => {
    let finishNotice!: () => void
    const hang = new Promise<void>(r => { finishNotice = r })
    ;(gateway as any).send = async (to: string, text: string) => {
      if (to === CHILD_B_THREAD) await hang
      sentThreads.push({ to, text })
      return { id: '1', channelId: to }
    }
    const entry = getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool')!
    entry.owed = ['1793732224.093010']

    const pending = bindConversation(registry.get('parent'), CONV, { target: 'child-b', why: 'handoff' })
    await new Promise(r => setTimeout(r, 20))
    // While destination's notice post is still hanging: binding moved, old holder already notified, owed already woken!
    expect(getConversationTable().get('C9', '1793732224.093001')?.specialist).toBe(CHILD_B_THREAD)
    expect(sentThreads.some(m => m.to === CHILD_A_THREAD && m.text.includes('child-b'))).toBe(true)
    expect(wokeApps.length).toBeGreaterThan(0)
    finishNotice()
    await pending
  })

  test('review #6: short id for a child thread bound through another app names the full id to a caller above the holder, never to unrelated callers', async () => {
    getConversationTable().bind('C9', '1793732224.093001', CHILD_A_THREAD, 'tool', 'sales')
    // Parent (above holder) gets pointed to the full id on both unbind and move.
    const unbindHint = await unbindConversation(registry.get('parent'), CONV)
    expect(unbindHint).toContain('slack:sales:C9:1793732224.093001')
    await expect(bindConversation(registry.get('parent'), CONV, { why: 'take' }))
      .rejects.toThrow('slack:sales:C9:1793732224.093001')
    await expect(bindConversation(registry.get('parent'), CONV, { target: 'child-b', why: 'move' }))
      .rejects.toThrow('slack:sales:C9:1793732224.093001')

    // Unrelated caller gets NO hint (no leak of another session's sales binding).
    expect(await unbindConversation(registry.get('unrelated'), CONV)).toBe(`${CONV} was not bound`)
    await expect(bindConversation(registry.get('unrelated'), CONV, { target: 'unrelated', why: 'probe' }))
      .rejects.not.toThrow('sales')
  })

  test('round 2 #1 (probes 1, 1b, 2, 3): move/release during active send counts in-progress separately and wakes remaining/failed owed messages', async () => {
    const TS = '1793732224.093001', M1 = '1793732224.093010'
    const tick = (ms = 15) => new Promise(r => setTimeout(r, ms))
    const OK: any = { ok: true, status: 'delivered', sessionId: 'x', sessionName: 'x', threadId: 'x', revived: false }
    let result: any = OK
    let gate: Promise<void> | undefined
    let open!: () => void
    const got: string[] = []
    const shut = () => { gate = new Promise(r => { open = r }) }
    const release = async () => { open?.(); gate = undefined; await getConversationTable().flush() }

    bindSlackDelivery({
      deliverToTarget: async (t: any, m: string) => {
        if (m.startsWith('[system]')) return OK
        const r = result
        got.push(`start:${t.to}`)
        if (gate) await gate
        got.push(`end:${t.to}:${r.ok ? 'ok' : 'fail'}`)
        return r
      },
      conversationSessionRunning: () => false,
      placesFree: () => 5,
    })
    try {
      const w = getConversationTable()

      // Probe 1: move while 1 message is actively being sent and succeeds -> counted as already being sent, not carried
      w.bind('C9', TS, CHILD_A_THREAD, 'tool')
      shut()
      w.handle({ channel: 'C9', ts: M1, threadTs: TS, user: 'UOWNER', text: 'hi' } as any)
      const f1 = w.flush(); await tick()
      const r1 = await bindConversation(registry.get('parent'), CONV, { why: 'take' })
      expect(r1).toContain('1 message already being sent to child-a')
      expect(r1).not.toContain('1 owed message carried')
      await release(); await f1
      expect(got).toEqual([`start:${CHILD_A_THREAD}`, `end:${CHILD_A_THREAD}:ok`])
      expect(w.get('C9', TS)?.owed).toBeUndefined()

      // Probe 1b: release while 1 message is actively being sent -> counted as already being sent, not dropped
      got.length = 0; w.unwatch('C9', TS)
      w.bind('C9', TS, CHILD_A_THREAD, 'tool')
      shut()
      w.handle({ channel: 'C9', ts: M1, threadTs: TS, user: 'UOWNER', text: 'hi' } as any)
      const f1b = w.flush(); await tick()
      const r1b = await unbindConversation(registry.get('parent'), CONV, 'done')
      expect(r1b).toContain('1 message already being sent (lost if that send fails)')
      expect(r1b).not.toContain('still owed were dropped')
      await release(); await f1b
      expect(got).toEqual([`start:${CHILD_A_THREAD}`, `end:${CHILD_A_THREAD}:ok`])

      // Probe 2: move while send is in progress and FAILS -> settles, wakes catch-up, replays to new holder!
      got.length = 0
      w.bind('C9', TS, CHILD_A_THREAD, 'tool')
      slackRuntimeDeps.wake = () => {
        wokeApps.push([])
        for (const e of w.list()) for (const t of e.owed ?? []) w.handle({ channel: 'C9', ts: t, threadTs: TS, user: 'UOWNER', text: 'hi' } as any)
      }
      result = { ok: false, failure: { kind: 'gone', reason: 'gone' } }
      shut()
      w.handle({ channel: 'C9', ts: M1, threadTs: TS, user: 'UOWNER', text: 'hi' } as any)
      const f2 = w.flush(); await tick()
      await bindConversation(registry.get('parent'), CONV, { why: 'take' })
      result = OK
      await release(); await f2; await tick(30); await w.flush()
      expect(got).toEqual([`start:${CHILD_A_THREAD}`, `end:${CHILD_A_THREAD}:fail`, `start:${PARENT_THREAD}`, `end:${PARENT_THREAD}:ok`])
      expect(w.get('C9', TS)?.owed).toBeUndefined()

      // Probe 3: multi-batch (6 long messages) moved during batch 1 -> batch 1 counted as sending, remaining 3 carried & woken after batch 1 settles
      got.length = 0; w.unwatch('C9', TS)
      w.bind('C9', TS, CHILD_A_THREAD, 'tool')
      slackRuntimeDeps.wake = () => {
        wokeApps.push([])
        for (const e of w.list()) for (const t of e.owed ?? []) w.handle({ channel: 'C9', ts: t, threadTs: TS, user: 'UOWNER', text: 'z'.repeat(5000) } as any)
      }
      shut()
      for (let i = 0; i < 6; i++) w.handle({ channel: 'C9', ts: `1793732224.09302${i}`, threadTs: TS, user: 'UOWNER', text: 'z'.repeat(5000) } as any)
      const f3 = w.flush(); await tick()
      const r3 = await bindConversation(registry.get('parent'), CONV, { why: 'take' })
      expect(r3).toContain('owed messages carried to parent')
      expect(r3).toContain('already being sent to child-a')
      await release(); await f3; await tick(40); await w.flush()
      // Batch 1 finished at child-a; remaining batch(es) went to parent, never to child-a; nothing left owed.
      expect(got.filter(x => x === `start:${CHILD_A_THREAD}`)).toHaveLength(1)
      expect(got.filter(x => x === `end:${PARENT_THREAD}:ok`).length).toBeGreaterThanOrEqual(1)
      expect(w.get('C9', TS)?.owed).toBeUndefined()
    } finally {
      bindSlackDelivery(slackTargets)
    }
  })

  test('round 2 #2 (probes 6, 7, 8, 13): tag takeover, specialist rename, and two-app isolation keep base behavior', async () => {
    const TS = '1793732224.093001', M1 = '1793732224.093010', M2 = '1793732224.093011'
    const tick = (ms = 15) => new Promise(r => setTimeout(r, ms))
    const OK: any = { ok: true, status: 'delivered', sessionId: 'x', sessionName: 'x', threadId: 'x', revived: false }
    let gate: Promise<void> | undefined
    let open!: () => void
    const got: string[] = []
    const shut = () => { gate = new Promise(r => { open = r }) }
    const slowAhead = async (seq: number) => {
      const w = getConversationTable()
      const slowTs = `179373200${seq}.000001`
      w.bind('C9', slowTs, UNRELATED_THREAD, 'tool')
      shut()
      w.handle({ channel: 'C9', ts: `179373200${seq}.000002`, threadTs: slowTs, user: 'UOWNER', text: 'slow' } as any)
      const f = w.flush(); await tick()
      return { f }
    }
    const release = async () => { open?.(); gate = undefined; await getConversationTable().flush() }

    bindSlackDelivery({
      deliverToTarget: async (t: any, m: string) => {
        if (m.startsWith('[system]')) return OK
        if (gate) await gate
        got.push(t.to)
        return OK
      },
      conversationSessionRunning: () => false,
      placesFree: () => 5,
    })
    try {
      const w = getConversationTable()

      // Probe 6: stranger message queued for session, then owner tag hands thread to owner-only specialist -> stranger's message STILL goes to session (not dropped!)
      const ownerOnlyToml = TOML.replace('reachable_by = ["role:anyone"]', 'reachable_by = ["role:owner"]')
      _setHydraConfigForTesting(hydra(ownerOnlyToml))
      const ownerOnlyView = view(ownerOnlyToml, { maxConversations: 30 })
      slackRuntimeDeps.view = () => ownerOnlyView
      w.bind('C1', TS, CHILD_A_THREAD, 'tool')
      const { f: f6a } = await slowAhead(1)
      w.handle({ channel: 'C1', ts: M1, threadTs: TS, user: 'USTRANGER', text: 'stranger note' } as any)
      const f6b = w.flush(); await tick()
      w.handle({ channel: 'C1', ts: M2, threadTs: TS, user: 'UOWNER', text: '<@UBOT> look' } as any)
      expect(w.get('C1', TS)?.specialist).toBe(FOOD)
      await release(); await Promise.all([f6a, f6b]); await w.flush()
      expect(got).toEqual([UNRELATED_THREAD, CHILD_A_THREAD, FOOD])
      expect(w.stats().dropped.refused ?? 0).toBe(0)

      // Probe 13: in-window (before flush) tag takeover behaves identically to base
      got.length = 0; for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
      w.bind('C1', TS, CHILD_A_THREAD, 'tool')
      w.handle({ channel: 'C1', ts: M1, threadTs: TS, user: 'USTRANGER', text: 'stranger note' } as any)
      w.handle({ channel: 'C1', ts: M2, threadTs: TS, user: 'UOWNER', text: '<@UBOT> look' } as any)
      await w.flush()
      expect(got).toEqual([FOOD])

      // Probe 7: specialist rename mid-queue keeps base behavior
      got.length = 0; for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
      _setHydraConfigForTesting(hydra(TOML))
      const baseView = view(TOML, { maxConversations: 30 })
      slackRuntimeDeps.view = () => baseView
      w.bind('C1', TS, FOOD, 'cli')
      const { f: f7a } = await slowAhead(2)
      w.handle({ channel: 'C1', ts: M1, threadTs: TS, user: 'UOWNER', text: 'q' } as any)
      const f7b = w.flush(); await tick()
      const renamedToml = TOML.replaceAll('food-t', 'food2').replace('[specialists.food2]', '[specialists.food2]\nrenamed_from = ["food-t"]')
      const renamedView = view(renamedToml, { maxConversations: 30 })
      _setHydraConfigForTesting(hydra(renamedToml))
      slackRuntimeDeps.view = () => renamedView
      await release(); await Promise.all([f7a, f7b]); await w.flush()
      expect(got).toEqual([UNRELATED_THREAD, FOOD])
      expect(w.get('C1', TS)?.owed).toBeUndefined()

      // Probe 8: two apps on one thread — moving sales while both are queued moves only sales
      got.length = 0; for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
      _setHydraConfigForTesting(hydra(TOML))
      const byApp: Record<string, any> = { default: view(TOML, { maxConversations: 30 }), sales: view(TOML, { app: 'sales', botUserId: 'USALES', maxConversations: 30 }) }
      slackRuntimeDeps.view = (a = 'default') => byApp[a]
      w.bind('C9', TS, CHILD_B_THREAD, 'tool')
      w.bind('C9', TS, CHILD_A_THREAD, 'tool', 'sales')
      const { f: f8a } = await slowAhead(3)
      w.handle({ channel: 'C9', ts: M1, threadTs: TS, user: 'UOWNER', text: '<@UBOT> default' } as any)
      w.handle({ app: 'sales', channel: 'C9', ts: M2, threadTs: TS, user: 'UOWNER', text: '<@USALES> sales' } as any)
      const f8b = w.flush(); await tick()
      await bindConversation(registry.get('parent'), `slack:sales:C9:${TS}`, { why: 'take sales only' })
      await release(); await Promise.all([f8a, f8b]); await w.flush()
      expect(got).toEqual([UNRELATED_THREAD, CHILD_B_THREAD, PARENT_THREAD])
    } finally {
      bindSlackDelivery(slackTargets)
    }
  })

  test('round 2 #5 (probes 11 & 12): queued reactions follow move/release/fail and guard redirect keeps redirect with updated fallback', async () => {
    const TS = '1793732224.093001', M1 = '1793732224.093010', M2 = '1793732224.093011'
    const tick = (ms = 15) => new Promise(r => setTimeout(r, ms))
    const OK: any = { ok: true, status: 'delivered', sessionId: 'x', sessionName: 'x', threadId: 'x', revived: false }
    let result: any = OK
    let gate: Promise<void> | undefined
    let open!: () => void
    const got: string[] = []
    const shut = () => { gate = new Promise(r => { open = r }) }
    const slowAhead = async (seq: number) => {
      const w = getConversationTable()
      const slowTs = `179373210${seq}.000001`
      w.bind('C9', slowTs, UNRELATED_THREAD, 'tool')
      shut()
      w.handle({ channel: 'C9', ts: `179373210${seq}.000002`, threadTs: slowTs, user: 'UOWNER', text: 'slow' } as any)
      const f = w.flush(); await tick()
      return { f }
    }
    const release = async () => { open?.(); gate = undefined; await getConversationTable().flush() }

    bindSlackDelivery({
      deliverToTarget: async (t: any, m: string) => {
        if (m.startsWith('[system]')) return OK
        const r = result
        if (gate) await gate
        got.push(t.to)
        return r
      },
      conversationSessionRunning: () => false,
      placesFree: () => 5,
    })
    try {
      const w = getConversationTable()

      // Probe 11: queued reactions across none / move / release / failmove
      const reactToml = `${TOML}[places."slack:C9"]\nreactions = "all"\n`
      _setHydraConfigForTesting(hydra(reactToml))
      const reactView = view(reactToml, { maxConversations: 30 })
      slackRuntimeDeps.view = () => reactView
      let seq = 1
      for (const op of ['none', 'move', 'release', 'failmove'] as const) {
        got.length = 0; for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
        w.bind('C9', TS, CHILD_A_THREAD, 'tool')
        const { f: fr0 } = await slowAhead(seq++)
        w.handleReaction({ channel: 'C9', itemTs: TS, itemUser: 'UOWNER', reaction: 'eyes', user: 'UOWNER', eventTs: '1793732300.000001' } as any)
        const fr1 = w.flush(); await tick()
        if (op === 'move' || op === 'failmove') await bindConversation(registry.get('parent'), CONV, { why: 'move reaction' })
        if (op === 'release') await unbindConversation(registry.get('parent'), CONV)
        if (op === 'failmove') result = { ok: false, failure: { kind: 'gone', reason: 'gone' } }
        await release(); await Promise.all([fr0, fr1]); await w.flush()
        result = OK
        if (op === 'none') expect(got).toEqual([UNRELATED_THREAD, CHILD_A_THREAD])
        if (op === 'move') expect(got).toEqual([UNRELATED_THREAD, PARENT_THREAD])
        if (op === 'release') expect(got).toEqual([UNRELATED_THREAD])
        if (op === 'failmove') expect(w.get('C9', TS)?.reacted).toBeUndefined()
      }

      // Probe 12 (review #5): guard redirect preserved across session move, with fallback updated to new holder
      got.length = 0; for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
      const guardToml = `${TOML}[guard]\ncommand = "g"\n`
      _setHydraConfigForTesting(hydra(guardToml))
      const guardView = view(guardToml, { maxConversations: 30 })
      slackRuntimeDeps.view = () => guardView
      ;(w as any).deps.guard = async (_g: any, i: any) => i.conversation === CONV ? { verdict: 'deliver', target: FOOD } : { verdict: 'deliver' }
      w.bind('C9', TS, CHILD_A_THREAD, 'tool')
      const { f: f12a } = await slowAhead(seq++)
      w.handle({ channel: 'C9', ts: M1, threadTs: TS, user: 'UOWNER', text: 'guarded' } as any)
      const f12b = w.flush(); await tick()
      await bindConversation(registry.get('parent'), CONV, { why: 'take' })
      await release(); await Promise.all([f12a, f12b]); await w.flush()
      expect(got).toEqual([UNRELATED_THREAD, FOOD])

      // And when the guard's specialist returns exit 8 (no session record), fallback goes to the NEW holder (PARENT_THREAD), not CHILD_A_THREAD
      got.length = 0; for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
      w.bind('C9', TS, CHILD_A_THREAD, 'tool')
      const { f: f12c } = await slowAhead(seq++)
      w.handle({ channel: 'C9', ts: M2, threadTs: TS, user: 'UOWNER', text: 'fallback test' } as any)
      const f12d = w.flush(); await tick()
      await bindConversation(registry.get('parent'), CONV, { why: 'take' })
      bindSlackDelivery({
        deliverToTarget: async (t: any, m: string) => {
          if (m.startsWith('[system]')) return OK
          got.push(t.to)
          if (t.to === FOOD) return { ok: false, failure: { kind: 'no-specialist', reason: 'no session record' } }
          return OK
        },
        conversationSessionRunning: () => false,
        placesFree: () => 5,
      })
      await release(); await Promise.all([f12c, f12d]); await w.flush()
      expect(got).toEqual([UNRELATED_THREAD, FOOD, PARENT_THREAD])
      delete (w as any).deps.guard
    } finally {
      delete (getConversationTable() as any).deps.guard
      bindSlackDelivery(slackTargets)
    }
  })

  test('round 2 #3 & #7 (probes 4 & 10): reply ts resolves to parent for move and release; notices avoid double period and include Slack link', async () => {
    const TS = '1793732224.093001', REPLY_TS = '1793732224.093010'
    const REPLY_CONV = `slack:C9:${REPLY_TS}`
    slackRuntimeDeps.readThread = async () => ({ via: 'bot', root: TS })

    // Probe 4: reply ts works for plain refusal, move to self ({ why }), move to another child ({ target, why }), and unbind
    getConversationTable().bind('C9', TS, CHILD_A_THREAD, 'tool')
    await expect(bindConversation(registry.get('parent'), REPLY_CONV)).rejects.toThrow('pass `why`')

    const movedSelf = await bindConversation(registry.get('parent'), REPLY_CONV, { why: 'taking over.' })
    expect(movedSelf).toContain(`${REPLY_TS} is a reply`)
    expect(getConversationTable().get('C9', TS)?.specialist).toBe(PARENT_THREAD)

    // Probe 10: losing notice has no double period ("taking over.. This session") and includes clickable Slack permalink
    const losingNotice = sentThreads.find(m => m.to === CHILD_A_THREAD)
    expect(losingNotice?.text).toContain('taking over. This session')
    expect(losingNotice?.text).not.toContain('..')
    expect(losingNotice?.text).toContain('https://x.slack.com/archives/C9/p1793732224093001')

    // Move child-a -> child-b via reply ts
    getConversationTable().bind('C9', TS, CHILD_A_THREAD, 'tool')
    const movedTarget = await bindConversation(registry.get('parent'), REPLY_CONV, { target: 'child-b', why: 'child-b owns the follow-up.' })
    expect(movedTarget).toContain(`${REPLY_TS} is a reply`)
    expect(getConversationTable().get('C9', TS)?.specialist).toBe(CHILD_B_THREAD)
    const moveNotice = sentThreads.filter(m => m.to === CHILD_A_THREAD).at(-1)
    expect(moveNotice?.text).toContain('child-b owns the follow-up. This session')
    expect(moveNotice?.text).not.toContain('..')

    // Release child-b via reply ts
    const released = await unbindConversation(registry.get('parent'), REPLY_CONV, 'all done.')
    expect(released).toContain(`${REPLY_TS} is a reply`)
    expect(released).toContain(`${CONV} is unbound`)
    expect(getConversationTable().get('C9', TS)).toBeUndefined()
    const relNotice = sentThreads.filter(m => m.to === CHILD_B_THREAD).at(-1)
    expect(relNotice?.text).toContain('all done. This session')
    expect(relNotice?.text).not.toContain('..')
    expect(relNotice?.text).toContain('https://x.slack.com/archives/C9/p1793732224093001')
  })

  test('round 3 #1: failed in-progress send after unbind records unbound drop and alerts for self-unbind (session & specialist), CLI unbind, parent release, and unbind on kill', async () => {
    const tick = (ms = 15) => new Promise(r => setTimeout(r, ms))
    const OK: any = { ok: true, status: 'delivered', sessionId: 'x', sessionName: 'x', threadId: 'x', revived: false }
    const FAIL = { ok: false as const, failure: { kind: 'gone' as const, reason: 'gone' } }
    let gate: Promise<void> | undefined
    let open!: () => void
    let nextResult: any = OK
    const shut = () => { gate = new Promise(r => { open = r }) }
    const release = async () => { open?.(); gate = undefined; await getConversationTable().flush() }

    bindSlackDelivery({
      deliverToTarget: async (_t: any, m: string) => {
        if (m.startsWith('[system]')) return OK
        const r = nextResult
        if (gate) await gate
        return r
      },
      conversationSessionRunning: () => false,
      placesFree: () => 5,
    })
    startConversationTable()
    try {
      const w = getConversationTable()
      const runCase = async (
        threadTs: string,
        msgTs: string,
        holder: string,
        expectedAlertTarget: string | undefined,
        act: (conv: string) => Promise<string | void>,
      ) => {
        const conv = `slack:C9:${threadTs}`
        const dropsBefore = w.stats().dropped.unbound ?? 0
        sentThreads.length = 0
        w.bind('C9', threadTs, holder, 'tool')
        nextResult = FAIL
        shut()
        w.handle({ channel: 'C9', ts: msgTs, threadTs, user: 'UOWNER', text: 'in flight' } as any)
        const f = w.flush(); await tick()
        const out = await act(conv)
        nextResult = OK
        await release(); await f
        expect(w.stats().dropped.unbound ?? 0).toBe(dropsBefore + 1)
        const dropAlert = sentThreads.find(m => m.text.includes('unbound') && m.text.includes(msgTs))
        expect(dropAlert).toBeDefined()
        if (expectedAlertTarget) expect(dropAlert?.to).toBe(expectedAlertTarget)
        return out
      }

      // 1a. Plain session self-unbind
      const selfOut = await runCase('1793733001.000001', '1793733001.000010', CHILD_A_THREAD, CHILD_A_THREAD,
        conv => unbindConversation(registry.get('child-a'), conv))
      expect(selfOut).toContain('1 message already being sent (lost if that send fails)')

      // 1b. Specialist self-unbind
      const specOut = await runCase('1793733002.000001', '1793733002.000010', FOOD, FOOD_THREAD,
        conv => unbindConversation(registry.get('food-sess'), conv))
      expect(specOut).toContain('1 message already being sent (lost if that send fails)')

      // 2. CLI unbind (`operatorUnbind`)
      const cliOut = await runCase('1793733003.000001', '1793733003.000010', CHILD_B_THREAD, CHILD_B_THREAD,
        async conv => operatorUnbind(conv))
      expect(cliOut).toContain('1 message already being sent (lost if that send fails)')

      // 3. Parent's release
      const parentOut = await runCase('1793733004.000001', '1793733004.000010', GRANDCHILD_THREAD, GRANDCHILD_THREAD,
        conv => unbindConversation(registry.get('parent'), conv, 'done'))
      expect(parentOut).toContain('1 message already being sent (lost if that send fails)')

      // 4. Unbind on kill (`session:death` with `deliberate: true`)
      live('kill-child', '1552619225032425199', { parentId: 'parent', spawnerThreadId: PARENT_THREAD })
      await runCase('1793733005.000001', '1793733005.000010', '1552619225032425199', '1552619225032425199', async () => {
        emit('session:death', { sessionId: 'kill-child', threadId: '1552619225032425199', wasOwner: true, tmuxName: 'kill-child', deliberate: true })
        await tick()
      })
    } finally {
      stopConversationTable()
      bindSlackDelivery(slackTargets)
    }
  })

  test('round 3 #2 (probe E): when Slack cannot be read, reply-ts release and move include uncheckedWhy without leaking to unrelated callers', async () => {
    const TS = '1793732224.093001', REPLY_CONV = 'slack:C9:1793732224.093010'
    getConversationTable().bind('C9', TS, CHILD_A_THREAD, 'tool')

    for (const [fn, expected] of [
      [async () => null, "not checked: Slack isn't connected"],
      [async () => { throw new Error('ratelimited') }, 'not checked: ratelimited'],
    ] as const) {
      slackRuntimeDeps.readThread = fn
      expect(await unbindConversation(registry.get('parent'), REPLY_CONV)).toContain(expected)
      await expect(bindConversation(registry.get('parent'), REPLY_CONV, { why: 'x' })).rejects.toThrow(expected)
      await expect(bindConversation(registry.get('parent'), REPLY_CONV, { target: 'child-b', why: 'x' })).rejects.toThrow(expected)
    }

    // Unrelated caller triggers zero Slack reads and gets no uncheckedWhy hint
    let calls = 0
    slackRuntimeDeps.readThread = async () => { calls++; return null }
    expect(await unbindConversation(registry.get('unrelated'), REPLY_CONV)).toBe(`${REPLY_CONV} was not bound`)
    await expect(bindConversation(registry.get('unrelated'), REPLY_CONV, { why: 'x' })).rejects.not.toThrow('not checked')
    expect(calls).toBe(0)
    expect(getConversationTable().get('C9', TS)?.specialist).toBe(CHILD_A_THREAD)
  })
})
