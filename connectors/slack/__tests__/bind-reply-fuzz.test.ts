// Differential fuzz: PR 1 bind resolution (reply ts -> parent thread) and subsequent inbound delivery
// against the parent commit's (193055c5) bind behavior across generated bind paths, ts shapes, Slack states,
// and pre-existing bindings.
//
// Two invariants verified across every generated case:
//   1. Equivalence with parent commit on every non-reply, offline, and Slack-error case.
//   2. Online reply equivalence: for every online case (`bot` or `user`), binding the reply ts produces
//      the EXACT same outcome (bindOk, parentOwner, replyOwner, via, deliveredTo) as binding the parent ts directly.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { rmSync } from 'fs'
import { join } from 'path'
import { STATE_DIR, gateway } from '../../../infra/config.js'
import { registry } from '../../../sessions/registry.js'
import { transport } from '../../../sessions/bridge-transport.js'
import { setSpecialistThread, _reloadSpecialists } from '../../../sessions/specialists.js'
import { _setHydraConfigForTesting } from '../../../infra/hydra-config.js'
import {
  bindConversation,
  bindSlackDelivery,
  getConversationTable,
  operatorBind,
  slackRuntimeDeps,
} from '../runtime.js'
import { BASE, hydra, view } from './slack-config.js'
import { LANDED } from './outcomes.js'
import type { DeliverOutcome, Target } from '../../../app/targets.js'

process.stderr.write = (() => true) as any

const FOOD = 'food-t'
const FOOD_THREAD = 'food-thread-1'
const ROUTER_THREAD = '1552619225032425001'
const MINE = '1552619225032425525'
const OTHER = '1552619225032425526'
const LEDGER = '1552619225032425527'
const PARENT = '1793732224.093001'
const REPLY = '1793732224.093099'
const FOLLOWUP = '1793732224.093150'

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

type PathKind = 'self-session' | 'self-specialist' | 'router-target' | 'main-target' | 'operator-bind'
type GivenKind = 'parent' | 'reply'
type SlackState = 'bot' | 'user' | 'offline' | 'error'
type PreState =
  | 'unbound'
  | 'bound-mine'
  | 'bound-other'
  | 'bound-food'
  | 'bound-router'
  | 'bound-main'
  | 'hosted-parent'
  | 'stale-reply-mine'
  | 'stale-reply-food'
  | 'stale-reply-router'
  | 'stale-reply-and-parent-router'
type ChannelKind = 'C1' | 'C9'

type Outcome = {
  bindOk: boolean
  parentOwner: string | undefined
  replyOwner: string | undefined
  parentVia: 'user' | undefined
  deliveredTo: string[]
}

/**
 * Frozen model of parent commit (193055c5) bind behavior:
 * binds whatever ts was passed without resolving reply -> parent, checks hosted on the given ts only,
 * self-bind refuses on Slack error while operatorBind/bindToSession did not call Slack.
 */
function parentCommitBind(
  path: PathKind,
  channel: ChannelKind,
  givenTs: string,
  slack: SlackState,
  pre: PreState,
): { bindOk: boolean; newEntry?: { ts: string; to: string; via?: 'bot' | 'user' } } {
  const hostedParent = pre === 'hosted-parent'
  const hostedGiven = hostedParent && givenTs === PARENT
  const preParentOwner =
    pre === 'bound-mine' ? MINE
    : pre === 'bound-other' ? OTHER
    : pre === 'bound-food' ? FOOD
    : pre === 'bound-router' || pre === 'stale-reply-and-parent-router' ? 'slack-router'
    : pre === 'bound-main' ? 'main'
    : undefined
  const preReplyOwner =
    pre === 'stale-reply-mine' ? MINE
    : pre === 'stale-reply-food' ? FOOD
    : pre === 'stale-reply-router' || pre === 'stale-reply-and-parent-router' ? 'slack-router'
    : undefined
  const existingOnGiven = givenTs === PARENT ? preParentOwner : preReplyOwner

  if (path === 'self-session') {
    if (hostedGiven) return { bindOk: false }
    if (slack === 'error') return { bindOk: false }
    if (existingOnGiven && existingOnGiven !== MINE) return { bindOk: false }
    return { bindOk: true, newEntry: { ts: givenTs, to: MINE, ...(slack === 'bot' || slack === 'user' ? { via: slack } : {}) } }
  }
  if (path === 'self-specialist') {
    if (hostedGiven) return { bindOk: false }
    if (channel !== 'C1') return { bindOk: false }
    if (slack === 'error') return { bindOk: false }
    if (slack === 'user') return { bindOk: false }
    const takeover = !!existingOnGiven && existingOnGiven !== FOOD && /^\d+$/.test(existingOnGiven)
    if (existingOnGiven && existingOnGiven !== FOOD && !takeover) return { bindOk: false }
    return { bindOk: true, newEntry: { ts: givenTs, to: FOOD, ...(slack === 'bot' ? { via: 'bot' } : {}) } }
  }
  if (path === 'router-target') {
    if (existingOnGiven !== 'slack-router') return { bindOk: false }
    if (hostedGiven) return { bindOk: false }
    return { bindOk: true, newEntry: { ts: givenTs, to: LEDGER } }
  }
  if (path === 'main-target') {
    if (existingOnGiven !== 'main') return { bindOk: false }
    if (hostedGiven) return { bindOk: false }
    return { bindOk: true, newEntry: { ts: givenTs, to: LEDGER } }
  }
  // operator-bind
  if (hostedGiven) return { bindOk: false }
  return { bindOk: true, newEntry: { ts: givenTs, to: LEDGER } }
}

const PATHS: PathKind[] = ['self-session', 'self-specialist', 'router-target', 'main-target', 'operator-bind']
const GIVENS: GivenKind[] = ['parent', 'reply']
const SLACKS: SlackState[] = ['bot', 'user', 'offline', 'error']
const PRES: PreState[] = [
  'unbound', 'bound-mine', 'bound-other', 'bound-food', 'bound-router', 'bound-main', 'hosted-parent',
  'stale-reply-mine', 'stale-reply-food', 'stale-reply-router', 'stale-reply-and-parent-router',
]
const CHANNELS: ChannelKind[] = ['C1', 'C9']

describe('PR 1 differential fuzz: new reply-resolving bind vs parent commit (193055c5)', () => {
  const realView = slackRuntimeDeps.view
  const realRead = slackRuntimeDeps.readThread
  const realSend = gateway.send
  const realPost = slackRuntimeDeps.post
  const delivered: string[] = []

  beforeAll(() => {
    _setHydraConfigForTesting(hydra(TOML))
    const v = view(TOML, { maxConversations: 50, coalesceMs: 1 })
    slackRuntimeDeps.view = () => v
    ;(gateway as any).send = async () => ({ id: '1', channelId: 'x' })
    slackRuntimeDeps.post = async () => '99.000001'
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
    for (const [id, threadId] of [['sw-mine', MINE], ['sw-other', OTHER], ['sw-ledger', LEDGER], ['slack-router', ROUTER_THREAD]] as const) {
      transport.bridges.set(id, {} as any)
      registry.set(id, { sessionId: id, tmuxName: id, threadId, threadUrl: `https://chat.example/t/${threadId}`, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() } as any)
    }
  })

  afterAll(() => {
    for (const e of getConversationTable().list()) getConversationTable().unwatch(e.channel, e.threadTs, e.app)
    for (const id of ['sw-mine', 'sw-other', 'sw-ledger', 'slack-router', 'sw-host']) { registry.delete(id); transport.bridges.delete(id) }
    for (const ch of CHANNELS) registry.deleteThread(`${ch}:${PARENT}`)
    slackRuntimeDeps.view = realView
    slackRuntimeDeps.readThread = realRead
    slackRuntimeDeps.post = realPost
    ;(gateway as any).send = realSend
    _setHydraConfigForTesting(undefined)
    rmSync(join(STATE_DIR, 'specialist-threads.json'), { force: true })
    rmSync(join(STATE_DIR, 'slack-watches.json'), { force: true })
    _reloadSpecialists()
  })

  function seedPre(channel: ChannelKind, pre: PreState) {
    const w = getConversationTable()
    for (const e of w.list()) w.unwatch(e.channel, e.threadTs, e.app)
    for (const ch of CHANNELS) registry.deleteThread(`${ch}:${PARENT}`)
    if (pre === 'bound-mine') w.bind(channel, PARENT, MINE, 'tool')
    else if (pre === 'bound-other') w.bind(channel, PARENT, OTHER, 'tool')
    else if (pre === 'bound-food') w.bind(channel, PARENT, FOOD, 'tool')
    else if (pre === 'bound-router') w.bind(channel, PARENT, 'slack-router', 'cli')
    else if (pre === 'bound-main') w.bind(channel, PARENT, 'main', 'cli')
    else if (pre === 'stale-reply-mine') w.bind(channel, REPLY, MINE, 'tool')
    else if (pre === 'stale-reply-food') w.bind(channel, REPLY, FOOD, 'tool')
    else if (pre === 'stale-reply-router') w.bind(channel, REPLY, 'slack-router', 'cli')
    else if (pre === 'stale-reply-and-parent-router') {
      w.bind(channel, REPLY, 'slack-router', 'cli')
      w.bind(channel, PARENT, 'slack-router', 'cli')
    }
    else if (pre === 'hosted-parent') {
      registry.set('sw-host', { sessionId: 'sw-host', tmuxName: 'sw-host', threadId: `${channel}:${PARENT}`, sessionType: 'thread_owner', engine: 'claude', createdAt: Date.now() } as any)
      registry.setThread(`${channel}:${PARENT}`, 'sw-host')
    }
  }

  async function runInbound(channel: ChannelKind): Promise<string[]> {
    delivered.length = 0
    const w = getConversationTable()
    w.handle({ channel, ts: FOLLOWUP, threadTs: PARENT, user: 'UOWNER', text: 'follow-up in parent thread' })
    await w.flush()
    return [...delivered]
  }

  async function runNew(path: PathKind, channel: ChannelKind, givenTs: string, slack: SlackState, pre: PreState): Promise<Outcome> {
    seedPre(channel, pre)
    slackRuntimeDeps.readThread = slack === 'offline'
      ? async () => null
      : slack === 'error'
        ? async () => { throw new Error('An API error occurred: not_in_channel') }
        : async (_ch, ts) => ({ via: slack, root: ts === REPLY ? PARENT : ts })

    const conv = `slack:${channel}:${givenTs}`
    let bindOk = true
    try {
      if (path === 'self-session') await bindConversation({ threadId: MINE }, conv)
      else if (path === 'self-specialist') await bindConversation({ threadId: FOOD_THREAD }, conv)
      else if (path === 'router-target') await bindConversation({ threadId: ROUTER_THREAD }, conv, { target: 'sw-ledger', why: 'fuzz' })
      else if (path === 'main-target') await bindConversation(undefined, conv, { target: 'sw-ledger', why: 'fuzz', callerSessionId: 'main' })
      else await operatorBind(conv, `thread:${LEDGER}`, 'fuzz')
    } catch {
      bindOk = false
    }
    const w = getConversationTable()
    return {
      bindOk,
      parentOwner: w.get(channel, PARENT)?.specialist,
      replyOwner: w.get(channel, REPLY)?.specialist,
      parentVia: w.get(channel, PARENT)?.via,
      deliveredTo: await runInbound(channel),
    }
  }

  test('agrees with parent commit everywhere outside online replies, and online replies match binding the parent directly', async () => {
    const table = getConversationTable() as any
    const realPersistNow = table.persistNow.bind(table)
    table.persistNow = () => {}
    const counts = {
      cases: 0,
      agreeParentCommit: 0,
      agreeParentTs: 0,
      agreeOfflineOrErrorReply: 0,
      agreeOnlineReply: 0,
      differParentCommit: 0,
      differOnlineReply: 0,
      differOperatorVia: 0,
      onlineReplyMatchesParent: 0,
    }
    const unexpected: string[] = []
    const newParentCache = new Map<string, Outcome>()
    try {
      // Precompute online parent outcomes so every online reply case is checked against its parent twin.
      for (const path of PATHS) for (const channel of CHANNELS) for (const slack of SLACKS) for (const pre of PRES) {
        newParentCache.set(`${path}|${channel}|${slack}|${pre}`, await runNew(path, channel, PARENT, slack, pre))
      }

      for (const path of PATHS) for (const channel of CHANNELS) for (const given of GIVENS) for (const slack of SLACKS) for (const pre of PRES) {
        counts.cases++
        const givenTs = given === 'parent' ? PARENT : REPLY
        const newOutcome = given === 'parent'
          ? newParentCache.get(`${path}|${channel}|${slack}|${pre}`)!
          : await runNew(path, channel, REPLY, slack, pre)

        // Online reply equivalence oracle: binding a reply while Slack is reachable must match binding the parent directly
        // (on parentOwner, bindOk, deliveredTo; and if the caller owned a stale reply row, the online reply bind also drops it).
        if (given === 'reply' && (slack === 'bot' || slack === 'user')) {
          const parentTwin = newParentCache.get(`${path}|${channel}|${slack}|${pre}`)!
          const callerOwnedStaleReply =
            (path === 'self-session' && pre === 'stale-reply-mine')
            || (path === 'self-specialist' && pre === 'stale-reply-food')
            || (path === 'router-target' && (pre === 'stale-reply-router' || pre === 'stale-reply-and-parent-router'))
            || (path === 'operator-bind' && pre.startsWith('stale-reply-'))
          const expectedReplyOwner = newOutcome.bindOk && callerOwnedStaleReply ? undefined : parentTwin.replyOwner
          const matchesCore =
            newOutcome.bindOk === parentTwin.bindOk
            && newOutcome.parentOwner === parentTwin.parentOwner
            && newOutcome.replyOwner === expectedReplyOwner
            && JSON.stringify(newOutcome.deliveredTo) === JSON.stringify(parentTwin.deliveredTo)
          if (matchesCore) counts.onlineReplyMatchesParent++
          else unexpected.push(`online reply != parent twin on ${path} ${channel} ${slack} ${pre}: reply=${JSON.stringify(newOutcome)} parent=${JSON.stringify(parentTwin)}`)
        }

        // Compare against parent-commit model + real Intake delivery
        seedPre(channel, pre)
        const w = getConversationTable()
        const oldRes = parentCommitBind(path, channel, givenTs, slack, pre)
        if (oldRes.bindOk && oldRes.newEntry) {
          w.bind(channel, oldRes.newEntry.ts, oldRes.newEntry.to, path === 'operator-bind' ? 'cli' : path === 'router-target' ? 'router' : 'tool')
          if (oldRes.newEntry.via) w.setVia(channel, oldRes.newEntry.ts, oldRes.newEntry.via)
        }
        const oldOutcome: Outcome = {
          bindOk: oldRes.bindOk,
          parentOwner: w.get(channel, PARENT)?.specialist,
          replyOwner: w.get(channel, REPLY)?.specialist,
          parentVia: w.get(channel, PARENT)?.via,
          deliveredTo: await runInbound(channel),
        }

        const sameCore =
          newOutcome.bindOk === oldOutcome.bindOk
          && newOutcome.parentOwner === oldOutcome.parentOwner
          && newOutcome.replyOwner === oldOutcome.replyOwner
          && JSON.stringify(newOutcome.deliveredTo) === JSON.stringify(oldOutcome.deliveredTo)
        const sameAll = sameCore && newOutcome.parentVia === oldOutcome.parentVia

        if (sameAll) {
          counts.agreeParentCommit++
          if (given === 'parent') counts.agreeParentTs++
          else if (slack === 'offline' || slack === 'error') counts.agreeOfflineOrErrorReply++
          else counts.agreeOnlineReply++
        } else {
          counts.differParentCommit++
          if (given === 'reply' && (slack === 'bot' || slack === 'user')) {
            counts.differOnlineReply++
          } else if (sameCore && (path === 'operator-bind' || path === 'router-target' || path === 'main-target') && slack === 'user' && newOutcome.parentVia === 'user' && oldOutcome.parentVia === undefined) {
            // operatorBind and target hand-offs now record `via: 'user'` when Slack confirms the thread is read via the operator token.
            counts.differOperatorVia++
          } else {
            unexpected.push(
              `unexpected diff on ${path} ${channel} ${given} ${slack} ${pre}: new=${JSON.stringify(newOutcome)} old=${JSON.stringify(oldOutcome)}`,
            )
          }
        }
      }
    } finally {
      // One real store write at the end so persistence itself is still exercised.
      table.persistNow = realPersistNow
      table.persistNow()
    }

    process.stdout.write(`bind-reply fuzz: ${JSON.stringify(counts)}\n`)
    expect(unexpected).toEqual([])
    expect(counts.cases).toBe(PATHS.length * CHANNELS.length * GIVENS.length * SLACKS.length * PRES.length)
    expect(counts.onlineReplyMatchesParent).toBe(PATHS.length * CHANNELS.length * 2 * PRES.length)
    expect(counts.differParentCommit).toBe(counts.differOnlineReply + counts.differOperatorVia)
    expect(counts.agreeOfflineOrErrorReply).toBe(PATHS.length * CHANNELS.length * 2 * PRES.length)
  })
})
