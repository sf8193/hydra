// Differential fuzz: PR 2 (a session above a child's thread can release or move its Slack thread)
// against a hand-written model of the pre-PR rules across generated (caller × action × holder) triples
// and subsequent inbound Slack messages, plus queued/in-progress delivery fuzz covering sends in progress,
// multi-batch bursts, failed sends, and tag takeovers.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, gateway } from '../../../infra/config.js'
import { registry, threadRegistry } from '../../../sessions/registry.js'
import { transport } from '../../../sessions/bridge-transport.js'
import { noteDeclaredRestrictions } from '../../../sessions/tool-surface.js'
import { registerProtocol, _resetForTesting as resetProtocols } from '../../../sessions/protocol-registry.js'
import { setSpecialistThread, _reloadSpecialists } from '../../../sessions/specialists.js'
import { _setHydraConfigForTesting } from '../../../infra/hydra-config.js'
import {
  bindConversation,
  bindSlackDelivery,
  getConversationTable,
  slackRuntimeDeps,
  unbindConversation,
} from '../runtime.js'
import { BASE, hydra, view } from './slack-config.js'
import { LANDED } from './outcomes.js'
import type { DeliverOutcome, Target } from '../../../app/targets.js'

process.stderr.write = (() => true) as any

const FOOD = 'food-t'
const FOOD_THREAD = 'food-thread-1'
const ROUTER_THREAD = '1552619225032425001'
const PARENT_THREAD = '1552619225032425200'
const CHILD_A_THREAD = '1552619225032425201'
const CHILD_B_THREAD = '1552619225032425202'
const GRANDCHILD_THREAD = '1552619225032425203'
const UNRELATED_THREAD = '1552619225032425204'
const ENDED_CHILD_THREAD = '1552619225032425205'
const RESTRICTED_PARENT_THREAD = '1552619225032425206'
const CONFINED_PARENT_THREAD = '1552619225032425207'
const CHILD_OF_R_THREAD = '1552619225032425208'
const CHILD_OF_C_THREAD = '1552619225032425209'
const PROTO_PARENT_THREAD = '1552619225032425210'
const CHILD_OF_P_THREAD = '1552619225032425211'

const THREAD_TS = '1793732224.093001'
const FOLLOWUP_TS = '1793732224.093150'
const CONV = `slack:C9:${THREAD_TS}`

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

type CallerKey =
  | 'parent'
  | 'child-a'
  | 'child-b'
  | 'grandchild'
  | 'unrelated'
  | 'parent-restricted'
  | 'parent-confined'
  | 'parent-proto'
  | 'parent-guest'
  | 'food-sess'
  | 'slack-router'
  | 'main'

type ActionKey =
  | 'unbind'
  | 'bind-why-self'
  | 'bind-target-self'
  | 'bind-target-child-b'
  | 'bind-target-grandchild'
  | 'bind-target-unrelated'
  | 'bind-target-router'
  | 'bind-target-restricted-child'
  | 'bind-target-ended-child'

type HolderKey =
  | 'child-a'
  | 'ended-child'
  | 'grandchild'
  | 'unrelated'
  | 'parent'
  | 'child-of-r'
  | 'child-of-c'
  | 'child-of-p'
  | 'food-t'
  | 'slack-router'
  | 'main'
  | 'unbound'

const HOLDER_VALUE: Record<HolderKey, string | undefined> = {
  'child-a': CHILD_A_THREAD,
  'ended-child': ENDED_CHILD_THREAD,
  grandchild: GRANDCHILD_THREAD,
  unrelated: UNRELATED_THREAD,
  parent: PARENT_THREAD,
  'child-of-r': CHILD_OF_R_THREAD,
  'child-of-c': CHILD_OF_C_THREAD,
  'child-of-p': CHILD_OF_P_THREAD,
  'food-t': FOOD,
  'slack-router': 'slack-router',
  main: 'main',
  unbound: undefined,
}

const CALLER_THREAD: Record<Exclude<CallerKey, 'main'>, string> = {
  parent: PARENT_THREAD,
  'child-a': CHILD_A_THREAD,
  'child-b': CHILD_B_THREAD,
  grandchild: GRANDCHILD_THREAD,
  unrelated: UNRELATED_THREAD,
  'parent-restricted': RESTRICTED_PARENT_THREAD,
  'parent-confined': CONFINED_PARENT_THREAD,
  'parent-proto': PROTO_PARENT_THREAD,
  'parent-guest': PARENT_THREAD,
  'food-sess': FOOD_THREAD,
  'slack-router': ROUTER_THREAD,
}

/** Hand-written model of pre-PR rules for (caller, action, holder). */
function parentCommitOutcome(
  caller: CallerKey,
  action: ActionKey,
  holder: HolderKey,
): { ok: boolean; owner: string | undefined } {
  const cur = HOLDER_VALUE[holder]
  const me =
    caller === 'main' ? 'main'
    : caller === 'food-sess' ? FOOD
    : caller === 'slack-router' ? 'slack-router'
    : caller === 'parent-guest' ? undefined
    : CALLER_THREAD[caller]

  if (action === 'unbind') {
    const unbindMe = caller === 'main' ? undefined : me
    if (!unbindMe) return { ok: false, owner: cur }
    if (!cur) return { ok: true, owner: undefined }
    if (cur !== unbindMe) return { ok: false, owner: cur }
    return { ok: true, owner: undefined }
  }
  if (action === 'bind-why-self') {
    // Parent commit routed `{ why }` with no target to bindToSession, which always threw (not main/router, or missing target).
    return { ok: false, owner: cur }
  }
  // bind-target-* in parent commit: only main and slack-router, only on a conversation bound to themselves, never to router/self.
  if (caller !== 'main' && caller !== 'slack-router') return { ok: false, owner: cur }
  const targetName =
    action === 'bind-target-self' ? caller
    : action === 'bind-target-child-b' ? 'child-b'
    : action === 'bind-target-grandchild' ? 'grandchild'
    : action === 'bind-target-unrelated' ? 'unrelated'
    : action === 'bind-target-restricted-child' ? 'child-restricted'
    : action === 'bind-target-ended-child' ? 'ended-child'
    : 'slack-router'
  if (targetName === 'main' || targetName === 'slack-router' || targetName === 'child-restricted' || targetName === 'ended-child') return { ok: false, owner: cur }
  if (cur !== me) return { ok: false, owner: cur }
  const destThread = CALLER_THREAD[targetName as Exclude<CallerKey, 'main'>]
  return { ok: true, owner: destThread }
}

/** Exact intended PR 2 authority relation: eligible unrestricted callers above a session-thread holder. */
const ABOVE_MAP: Partial<Record<CallerKey, ReadonlySet<HolderKey>>> = {
  parent: new Set<HolderKey>(['child-a', 'ended-child', 'grandchild']),
  'child-a': new Set<HolderKey>(['grandchild']),
}

function isExpectedPr2Diff(caller: CallerKey, action: ActionKey, holder: HolderKey): boolean {
  const above = ABOVE_MAP[caller]
  if (!above?.has(holder)) return false
  if (action === 'unbind' || action === 'bind-why-self' || action === 'bind-target-self') return true
  if (action === 'bind-target-child-b') return caller === 'parent'
  if (action === 'bind-target-grandchild') return caller === 'parent' || caller === 'child-a'
  return false
}

const CALLERS: CallerKey[] = [
  'parent', 'child-a', 'child-b', 'grandchild', 'unrelated',
  'parent-restricted', 'parent-confined', 'parent-proto', 'parent-guest',
  'food-sess', 'slack-router', 'main',
]
const ACTIONS: ActionKey[] = [
  'unbind', 'bind-why-self', 'bind-target-self', 'bind-target-child-b',
  'bind-target-grandchild', 'bind-target-unrelated', 'bind-target-router',
  'bind-target-restricted-child', 'bind-target-ended-child',
]
const HOLDERS: HolderKey[] = [
  'child-a', 'ended-child', 'grandchild', 'unrelated', 'parent',
  'child-of-r', 'child-of-c', 'child-of-p', 'food-t', 'slack-router', 'main', 'unbound',
]

describe('PR 2 differential fuzz: parent child-thread release/move vs hand-written pre-PR model', () => {
  const realView = slackRuntimeDeps.view
  const realRead = slackRuntimeDeps.readThread
  const realSend = gateway.send
  const realPost = slackRuntimeDeps.post
  const realWake = slackRuntimeDeps.wake
  const delivered: string[] = []
  const createdIds: string[] = []
  const createdThreads: string[] = []

  function live(
    id: string,
    threadId: string,
    opts: { parentId?: string; spawnerThreadId?: string; sessionType?: 'thread_owner' | 'thread_guest' } = {},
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
    } as any)
    if ((opts.sessionType ?? 'thread_owner') === 'thread_owner') {
      registry.setThread(threadId, id)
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
  }

  beforeAll(() => {
    _setHydraConfigForTesting(hydra(TOML))
    const v = view(TOML, { maxConversations: 50, coalesceMs: 1 })
    slackRuntimeDeps.view = () => v
    slackRuntimeDeps.readThread = async (_c, ts) => ({ via: 'bot', root: ts })
    slackRuntimeDeps.post = async () => '99.000001'
    slackRuntimeDeps.wake = () => {}
    ;(gateway as any).send = async () => ({ id: '1', channelId: 'x' })
    bindSlackDelivery({
      deliverToTarget: async (target: Target): Promise<DeliverOutcome> => {
        delivered.push('to' in target ? target.to : 'perConversation' in target ? target.perConversation : 'spawn')
        return LANDED
      },
      conversationSessionRunning: () => false,
      placesFree: () => 5,
    })

    setSpecialistThread(FOOD, FOOD_THREAD)
    setSpecialistThread('slack-router', ROUTER_THREAD)
    live('parent', PARENT_THREAD)
    live('child-a', CHILD_A_THREAD, { parentId: 'parent', spawnerThreadId: PARENT_THREAD })
    live('child-b', CHILD_B_THREAD, { parentId: 'parent', spawnerThreadId: PARENT_THREAD })
    live('grandchild', GRANDCHILD_THREAD, { parentId: 'child-a', spawnerThreadId: CHILD_A_THREAD })
    live('unrelated', UNRELATED_THREAD)
    live('parent-restricted', RESTRICTED_PARENT_THREAD)
    live('child-of-r', CHILD_OF_R_THREAD, { parentId: 'parent-restricted', spawnerThreadId: RESTRICTED_PARENT_THREAD })
    live('parent-confined', CONFINED_PARENT_THREAD)
    live('child-of-c', CHILD_OF_C_THREAD, { parentId: 'parent-confined', spawnerThreadId: CONFINED_PARENT_THREAD })
    live('parent-proto', PROTO_PARENT_THREAD)
    live('child-of-p', CHILD_OF_P_THREAD, { parentId: 'parent-proto', spawnerThreadId: PROTO_PARENT_THREAD })
    live('parent-guest', PARENT_THREAD, { sessionType: 'thread_guest' })
    live('child-restricted', '1552619225032425212', { parentId: 'parent', spawnerThreadId: PARENT_THREAD })
    noteDeclaredRestrictions('child-restricted', { restricted: true })
    live('food-sess', FOOD_THREAD)
    live('slack-router', ROUTER_THREAD)

    createdThreads.push(ENDED_CHILD_THREAD)
    threadRegistry.set(ENDED_CHILD_THREAD, {
      threadId: ENDED_CHILD_THREAD,
      threadUrl: `https://chat.example/t/${ENDED_CHILD_THREAD}`,
      sessionHistory: [{
        sessionId: 'ended-child',
        tmuxName: 'ended-child',
        createdAt: Date.now() - 60_000,
        endedAt: Date.now() - 10_000,
        parentId: 'parent',
        spawnerThreadId: PARENT_THREAD,
      }],
    } as any)

    noteDeclaredRestrictions('parent-restricted', { restricted: true })
    noteDeclaredRestrictions('parent-confined', { writeConfined: true })
    registerProtocol('fuzz-proto', { isParticipant: (id: string) => id === 'parent-proto' } as any)
  })

  afterAll(() => {
    for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs, e.app)
    for (const id of createdIds.splice(0)) { registry.delete(id); transport.bridges.delete(id) }
    for (const t of createdThreads.splice(0)) { registry.deleteThread(t); threadRegistry.delete(t) }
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

  function seed(holder: HolderKey) {
    const w = getConversationTable()
    for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
    const val = HOLDER_VALUE[holder]
    if (val) w.bind('C9', THREAD_TS, val, 'tool')
  }

  async function runInbound(): Promise<string[]> {
    delivered.length = 0
    const w = getConversationTable()
    w.handle({ channel: 'C9', ts: FOLLOWUP_TS, threadTs: THREAD_TS, user: 'UOWNER', text: 'follow-up in C9' })
    await w.flush()
    return [...delivered]
  }

  test('agrees with parent commit everywhere except eligible parent release/move of a child session thread', async () => {
    const table = getConversationTable() as any
    const realPersistNow = table.persistNow.bind(table)
    table.persistNow = () => {}
    const counts = {
      cases: 0,
      agree: 0,
      differ: 0,
      differParentRelease: 0,
      differParentMove: 0,
    }
    const unexpected: string[] = []
    try {
      for (const caller of CALLERS) for (const action of ACTIONS) for (const holder of HOLDERS) {
        counts.cases++
        seed(holder)

        const callerInfo = caller === 'main' ? undefined : registry.get(caller)
        const callerSessionId = caller === 'main' ? 'main' : caller
        let newOk = true
        try {
          if (action === 'unbind') {
            await unbindConversation(callerInfo, CONV, 'fuzz release')
          } else if (action === 'bind-why-self') {
            await bindConversation(callerInfo, CONV, { why: 'fuzz take', callerSessionId })
          } else {
            const target =
              action === 'bind-target-self' ? caller
              : action === 'bind-target-child-b' ? 'child-b'
              : action === 'bind-target-grandchild' ? 'grandchild'
              : action === 'bind-target-unrelated' ? 'unrelated'
              : action === 'bind-target-restricted-child' ? 'child-restricted'
              : action === 'bind-target-ended-child' ? 'ended-child'
              : 'slack-router'
            await bindConversation(callerInfo, CONV, { target, why: 'fuzz move', callerSessionId })
          }
        } catch {
          newOk = false
        }
        const newOwner = getConversationTable().get('C9', THREAD_TS)?.specialist
        const newDelivered = await runInbound()

        // Compare against parent commit model + real Intake delivery
        const old = parentCommitOutcome(caller, action, holder)
        const w = getConversationTable()
        for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
        if (old.owner) w.bind('C9', THREAD_TS, old.owner, 'tool')
        const oldDelivered = await runInbound()

        const same =
          newOk === old.ok
          && newOwner === old.owner
          && JSON.stringify(newDelivered) === JSON.stringify(oldDelivered)

        const expected = isExpectedPr2Diff(caller, action, holder)
        if (same) {
          counts.agree++
          if (expected) unexpected.push(`agreed but expected diff: ${caller} ${action} ${holder}`)
        } else {
          counts.differ++
          const expectedOwner =
            action === 'unbind' ? undefined
            : action === 'bind-why-self' || action === 'bind-target-self' ? CALLER_THREAD[caller as Exclude<CallerKey, 'main'>]
            : action === 'bind-target-child-b' ? CHILD_B_THREAD
            : GRANDCHILD_THREAD
          const expectedDelivered = expectedOwner ? [expectedOwner] : []
          if (expected && newOk && !old.ok && newOwner === expectedOwner && JSON.stringify(newDelivered) === JSON.stringify(expectedDelivered)) {
            if (action === 'unbind') counts.differParentRelease++
            else counts.differParentMove++
          } else {
            unexpected.push(
              `unexpected diff on ${caller} ${action} ${holder}: new={ok:${newOk},owner:${newOwner},del:${JSON.stringify(newDelivered)}} old={ok:${old.ok},owner:${old.owner},del:${JSON.stringify(oldDelivered)}} expectedOwner=${expectedOwner}`,
            )
          }
        }
      }
    } finally {
      // One real store write at the end so persistence itself is still exercised.
      table.persistNow = realPersistNow
      table.persistNow()
    }

    process.stdout.write(`parent-child-bind fuzz: ${JSON.stringify(counts)}\n`)
    expect(unexpected).toEqual([])
    expect(counts.cases).toBe(CALLERS.length * ACTIONS.length * HOLDERS.length)
    expect(counts.differ).toBe(counts.differParentRelease + counts.differParentMove)
    expect(counts.differParentRelease).toBeGreaterThan(0)
    expect(counts.differParentMove).toBeGreaterThan(0)
  })

  test('queued-delivery fuzz behind a slow delivery: ordinary deliveries unchanged, moves deliver once to new holder, releases deliver to nobody', async () => {
    const tick = (ms = 5) => new Promise(r => setTimeout(r, ms))
    let gate: Promise<void> | undefined
    let openGate!: () => void
    const queueDelivered: string[] = []
    bindSlackDelivery({
      deliverToTarget: async (target: Target, msg: string): Promise<DeliverOutcome> => {
        if (msg.startsWith('[system]')) return LANDED
        if (gate) await gate
        queueDelivered.push('to' in target ? target.to : 'perConversation' in target ? target.perConversation : 'spawn')
        return LANDED
      },
      conversationSessionRunning: () => false,
      placesFree: () => 5,
    })

    const Q_HOLDERS: ('child-a' | 'ended-child' | 'grandchild' | 'unrelated' | 'food-t' | 'main')[] = [
      'child-a', 'ended-child', 'grandchild', 'unrelated', 'food-t', 'main',
    ]
    const Q_CALLERS: ('parent' | 'unrelated' | 'child-a')[] = ['parent', 'unrelated', 'child-a']
    const Q_OPS: ('none' | 'move-self' | 'move-child-b' | 'release')[] = ['none', 'move-self', 'move-child-b', 'release']

    const counts = { cases: 0, unchangedOrdinary: 0, movedQueued: 0, releasedQueued: 0 }
    const unexpected: string[] = []
    let seq = 0

    for (const holder of Q_HOLDERS) for (const caller of Q_CALLERS) for (const op of Q_OPS) {
      counts.cases++
      const slowThread = `1793731${String(++seq).padStart(3, '0')}.000001`
      const slowMsg = `1793731${String(seq).padStart(3, '0')}.000002`
      const targetThread = `1793732${String(seq).padStart(3, '0')}.000001`
      const targetMsg = `1793732${String(seq).padStart(3, '0')}.000010`
      const conv = `slack:C9:${targetThread}`
      const holderVal = HOLDER_VALUE[holder]!
      const w = getConversationTable()
      for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
      queueDelivered.length = 0

      // Seed a slow conversation ahead in the delivery chain and our target conversation behind it.
      w.bind('C9', slowThread, UNRELATED_THREAD, 'tool')
      w.bind('C9', targetThread, holderVal, 'tool')
      gate = new Promise(r => { openGate = r })
      w.handle({ channel: 'C9', ts: slowMsg, threadTs: slowThread, user: 'UOP', text: 'slow ahead' })
      const f0 = w.flush()
      await tick()
      w.handle({ channel: 'C9', ts: targetMsg, threadTs: targetThread, user: 'UOP', text: 'queued behind' })
      const f1 = w.flush()
      await tick()

      // Perform the mid-queue operation
      const callerInfo = registry.get(caller)
      let ok = true
      let releaseText = ''
      if (op !== 'none') {
        try {
          if (op === 'release') releaseText = await unbindConversation(callerInfo, conv, 'queued release')
          else if (op === 'move-self') await bindConversation(callerInfo, conv, { why: 'queued take' })
          else await bindConversation(callerInfo, conv, { target: 'child-b', why: 'queued move' })
        } catch {
          ok = false
        }
      }

      // Unblock the slow delivery ahead in the queue and let everything drain.
      openGate(); gate = undefined
      await Promise.all([f0, f1]); await w.flush()

      const above = ABOVE_MAP[caller]?.has(holder) ?? false
      const selfRelease = op === 'release' && caller === holder
      const expectMoveSelf = op === 'move-self' && above
      const expectMoveChildB = op === 'move-child-b' && above && caller === 'parent'
      const expectRelease = op === 'release' && (above || selfRelease)

      if (expectRelease) {
        counts.releasedQueued++
        if (!ok || !releaseText.includes('1 message it still owed were dropped') || JSON.stringify(queueDelivered) !== JSON.stringify([UNRELATED_THREAD])) {
          unexpected.push(`release failed ${holder}/${caller}: ok=${ok} text=${releaseText} del=${JSON.stringify(queueDelivered)}`)
        }
      } else if (expectMoveSelf || expectMoveChildB) {
        counts.movedQueued++
        const dest = expectMoveSelf ? CALLER_THREAD[caller] : CHILD_B_THREAD
        const entryAfter = w.get('C9', targetThread)
        if (!ok || JSON.stringify(queueDelivered) !== JSON.stringify([UNRELATED_THREAD, dest]) || entryAfter?.owed?.length) {
          unexpected.push(`move failed ${holder}/${caller}/${op}: ok=${ok} del=${JSON.stringify(queueDelivered)} owed=${JSON.stringify(entryAfter?.owed)}`)
        }
      } else {
        counts.unchangedOrdinary++
        if (JSON.stringify(queueDelivered) !== JSON.stringify([UNRELATED_THREAD, holderVal])) {
          unexpected.push(`ordinary delivery changed ${holder}/${caller}/${op}: del=${JSON.stringify(queueDelivered)} want=${JSON.stringify([UNRELATED_THREAD, holderVal])}`)
        }
      }
    }

    process.stdout.write(`queued-delivery fuzz: ${JSON.stringify(counts)}\n`)
    expect(unexpected).toEqual([])
    expect(counts.cases).toBe(Q_HOLDERS.length * Q_CALLERS.length * Q_OPS.length)
    expect(counts.movedQueued).toBeGreaterThan(0)
    expect(counts.releasedQueued).toBeGreaterThan(0)
    expect(counts.unchangedOrdinary).toBeGreaterThan(0)
  }, 30_000)

  test('in-progress, multi-batch, failed-send, and tag-takeover delivery fuzz', async () => {
    const tick = (ms = 8) => new Promise(r => setTimeout(r, ms))
    let gate: Promise<void> | undefined
    let openGate!: () => void
    let failFirst = false
    const events: string[] = []
    const deliveredIds: { to: string; ids: string[] }[] = []
    const ownerOnlyToml = TOML.replace('reachable_by = ["role:anyone"]', 'reachable_by = ["role:owner"]')
    const ownerOnlyView = view(ownerOnlyToml, { maxConversations: 50, coalesceMs: 1 })
    const defaultView = view(TOML, { maxConversations: 50, coalesceMs: 1 })

    bindSlackDelivery({
      deliverToTarget: async (target: Target, msg: string): Promise<DeliverOutcome> => {
        if (msg.startsWith('[system]')) return LANDED
        const to = 'to' in target ? target.to : 'perConversation' in target ? target.perConversation : 'spawn'
        const shouldFail = failFirst
        if (shouldFail) failFirst = false
        if (gate) await gate
        events.push(`${to}:${shouldFail ? 'fail' : 'ok'}`)
        const ids = [...new Set([...msg.matchAll(/#(\d+)#/g)].map(m => m[1]!))]
        if (!shouldFail && ids.length) deliveredIds.push({ to, ids })
        return shouldFail ? ({ ok: false, failure: { kind: 'gone', reason: 'gone' } } as DeliverOutcome) : LANDED
      },
      conversationSessionRunning: () => false,
      placesFree: () => 5,
    })

    const SCENARIOS = ['in-progress-ok', 'in-progress-fail', 'multi-batch', 'tag-takeover'] as const
    const HOLDERS = ['child-a', 'ended-child', 'grandchild'] as const
    const OPS = ['move-self', 'move-child-b', 'release'] as const
    const counts = { cases: 0, inProgressOk: 0, inProgressFail: 0, multiBatch: 0, tagTakeover: 0 }
    const unexpected: string[] = []
    let seq = 0

    for (const scenario of SCENARIOS) for (const holder of HOLDERS) for (const op of OPS) {
      counts.cases++
      const ts = `179374${String(++seq).padStart(4, '0')}.000001`
      const conv = `slack:C9:${ts}`
      const holderThread = HOLDER_VALUE[holder]!
      const w = getConversationTable()
      for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
      events.length = 0
      deliveredIds.length = 0
      failFirst = false
      gate = undefined

      if (scenario === 'tag-takeover') {
        counts.tagTakeover++
        _setHydraConfigForTesting(hydra(ownerOnlyToml))
        slackRuntimeDeps.view = () => ownerOnlyView
        slackRuntimeDeps.wake = () => {}
        const slowTs = `179374${String(++seq).padStart(4, '0')}.000001`
        const c1Conv = `slack:C1:${ts}`
        w.bind('C9', slowTs, UNRELATED_THREAD, 'tool')
        w.bind('C1', ts, holderThread, 'tool')
        gate = new Promise(r => { openGate = r })
        w.handle({ channel: 'C9', ts: `${slowTs.slice(0, -1)}2`, threadTs: slowTs, user: 'UOP', text: 'slow' })
        const f0 = w.flush(); await tick()
        w.handle({ channel: 'C1', ts: `${ts.slice(0, -1)}2`, threadTs: ts, user: 'USTRANGER', text: 'stranger note' })
        const f1 = w.flush(); await tick()
        // Owner tags bot in C1 -> specialist FOOD takes over from holderThread while stranger's message is queued.
        w.handle({ channel: 'C1', ts: `${ts.slice(0, -1)}3`, threadTs: ts, user: 'UOWNER', text: '<@UBOT> look' })
        // Now parent attempts `op` while queued: specialist binding must refuse every op, leaving takeover intact.
        const parent = registry.get('parent')
        let refused = false
        try {
          if (op === 'release') await unbindConversation(parent, c1Conv, 'fuzz release')
          else if (op === 'move-self') await bindConversation(parent, c1Conv, { why: 'fuzz take' })
          else await bindConversation(parent, c1Conv, { target: 'child-b', why: 'fuzz move' })
        } catch {
          refused = true
        }
        openGate(); gate = undefined
        await Promise.all([f0, f1]); await w.flush()
        // Parent op must be refused, and stranger's queued message MUST still go to holderThread, tag to FOOD.
        if (!refused || w.get('C1', ts)?.specialist !== FOOD || JSON.stringify(events) !== JSON.stringify([`${UNRELATED_THREAD}:ok`, `${holderThread}:ok`, `${FOOD}:ok`])) {
          unexpected.push(`tag-takeover ${holder}/${op}: refused=${refused} owner=${w.get('C1', ts)?.specialist} events=${JSON.stringify(events)}`)
        }
        continue
      }

      _setHydraConfigForTesting(hydra(TOML))
      slackRuntimeDeps.view = () => defaultView
      w.bind('C9', ts, holderThread, 'tool')
      const msgCount = scenario === 'multi-batch' ? 6 : 1
      const bodyByTs = new Map<string, string>()
      for (let i = 0; i < msgCount; i++) {
        const mts = `${ts.slice(0, -2)}${String(10 + i)}`
        bodyByTs.set(mts, `#${i}#${scenario === 'multi-batch' ? 'z'.repeat(5000) : 'msg'}`)
      }
      slackRuntimeDeps.wake = () => {
        for (const e of w.list()) for (const t of [...(e.owed ?? [])]) w.handle({ channel: 'C9', ts: t, threadTs: ts, user: 'UOP', text: bodyByTs.get(t) ?? 'msg' })
      }
      const dropsBefore = w.stats().dropped.unbound ?? 0
      if (scenario === 'in-progress-fail') failFirst = true
      gate = new Promise(r => { openGate = r })
      for (const [mts, text] of bodyByTs) {
        w.handle({ channel: 'C9', ts: mts, threadTs: ts, user: 'UOP', text })
      }
      const f = w.flush(); await tick()

      const parent = registry.get('parent')
      let text = ''
      if (op === 'release') text = await unbindConversation(parent, conv, 'fuzz release')
      else if (op === 'move-self') text = await bindConversation(parent, conv, { why: 'fuzz take' })
      else text = await bindConversation(parent, conv, { target: 'child-b', why: 'fuzz move' })

      openGate(); gate = undefined
      await f; await tick(25); await w.flush()
      const dest = op === 'move-self' ? PARENT_THREAD : CHILD_B_THREAD

      if (scenario === 'in-progress-ok') {
        counts.inProgressOk++
        const okText = op === 'release'
          ? text.includes('1 message already being sent (lost if that send fails)')
          : text.includes('1 message already being sent')
        if (!okText || JSON.stringify(events) !== JSON.stringify([`${holderThread}:ok`]) || w.get('C9', ts)?.owed?.length || (w.stats().dropped.unbound ?? 0) !== dropsBefore) {
          unexpected.push(`in-progress-ok ${holder}/${op}: text=${text} events=${JSON.stringify(events)} owed=${JSON.stringify(w.get('C9', ts)?.owed)}`)
        }
      } else if (scenario === 'in-progress-fail') {
        counts.inProgressFail++
        if (op === 'release') {
          // Failed send after release MUST record the drop in stats().dropped.unbound (never silent loss).
          const dropsAfter = w.stats().dropped.unbound ?? 0
          if (!text.includes('1 message already being sent (lost if that send fails)') || JSON.stringify(events) !== JSON.stringify([`${holderThread}:fail`]) || dropsAfter !== dropsBefore + 1) {
            unexpected.push(`in-progress-fail release ${holder}: text=${text} events=${JSON.stringify(events)} drops=${dropsBefore}->${dropsAfter}`)
          }
        } else {
          // Failed in-progress send wakes after settling and lands at the new holder, with nothing left owed.
          if (JSON.stringify(events) !== JSON.stringify([`${holderThread}:fail`, `${dest}:ok`]) || w.get('C9', ts)?.owed?.length) {
            unexpected.push(`in-progress-fail ${holder}/${op}: events=${JSON.stringify(events)} owed=${JSON.stringify(w.get('C9', ts)?.owed)}`)
          }
        }
      } else {
        counts.multiBatch++
        const oldBatches = deliveredIds.filter(d => d.to === holderThread)
        const newBatches = deliveredIds.filter(d => d.to === dest)
        const oldIds = oldBatches.flatMap(d => d.ids)
        const newIds = newBatches.flatMap(d => d.ids)
        const allIds = [...oldIds, ...newIds]
        if (op === 'release') {
          const dropsAfter = w.stats().dropped.unbound ?? 0
          const expectedDropped = 6 - oldIds.length
          if (oldBatches.length !== 1 || newBatches.length !== 0 || oldIds.length === 0 || oldIds.length >= 6 || dropsAfter !== dropsBefore + expectedDropped || !text.includes('already being sent (lost if that send fails)') || !text.includes('still owed were dropped')) {
            unexpected.push(`multi-batch release ${holder}: oldIds=${JSON.stringify(oldIds)} drops=${dropsBefore}->${dropsAfter} text=${text}`)
          }
        } else {
          // Every message #0..#5 delivered exactly once in order: batch 1 prefix to old holder, remaining suffix to dest.
          const wantAll = ['0', '1', '2', '3', '4', '5']
          if (oldBatches.length !== 1 || newBatches.length < 1 || JSON.stringify(allIds) !== JSON.stringify(wantAll) || w.get('C9', ts)?.owed?.length || !text.includes('already being sent') || !text.includes('owed messages carried')) {
            unexpected.push(`multi-batch ${holder}/${op}: oldIds=${JSON.stringify(oldIds)} newIds=${JSON.stringify(newIds)} owed=${JSON.stringify(w.get('C9', ts)?.owed)} text=${text}`)
          }
        }
      }
    }

    _setHydraConfigForTesting(hydra(TOML))
    slackRuntimeDeps.view = () => defaultView
    slackRuntimeDeps.wake = () => {}
    process.stdout.write(`extended delivery fuzz: ${JSON.stringify(counts)}\n`)
    expect(unexpected).toEqual([])
    expect(counts.cases).toBe(SCENARIOS.length * HOLDERS.length * OPS.length)
  }, 30_000)
})
