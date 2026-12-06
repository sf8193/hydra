import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { handleCLIRequest, type CLIRequest } from '../../app/cli-handler.js'
import { markRevived, registry, threadRegistry, type SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { _setRecoveryDeps, _resetRecoveryDeps, reviveDeps } from '../../app/recovery.js'
import { _resetBackoff } from '../../infra/recovery-backoff.js'
import { _setDaemonStartedAtForTesting } from '../../sessions/occupancy.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { killSession } from '../../app/session-lifecycle.js'
import { killsInProgress } from '../../app/lifecycle/kill.js'
import { gateway } from '../../infra/config.js'
import { fakeAdapter } from './test-harness.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

let n = 0
const sessions: string[] = []
const threads: string[] = []
const realThreadExists = reviveDeps.threadExists
let spawns: any[][] = []
const delivered: { to: string; content: string }[] = []
const saved = { send: gateway.send, deliver: transport.deliver }

function seedSession(o: { name: string; parentId?: string | null; alive?: boolean; connected?: boolean }): SessionInfo {
  const threadId = `ff-thread-${++n}`, sessionId = `ff-sess-${n}`
  threadRegistry.threads.set(threadId, { threadId, topic: o.name, respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0,
    sessionHistory: [{ sessionId, tmuxName: o.name, originType: 'spawn', startedAt: 1, messageCount: 0 }] } as any)
  const info = {
    sessionId, tmuxName: o.name, topic: o.name, threadId, createdAt: Date.now() - 10 * 60_000, lastActive: Date.now(),
    listening: false, engine: 'claude', sessionType: 'thread_owner', ...(o.parentId !== undefined && { parentId: o.parentId }),
    adapter: fakeAdapter({ isAlive: () => o.alive ?? true, stop: async () => ({}), usage: () => undefined }),
  } as unknown as SessionInfo
  registry.set(sessionId, info)
  registry.setThread(threadId, sessionId)
  if (o.connected) transport.bridges.set(sessionId, { sessionId, socket: { destroyed: false, write: () => true } } as any)
  sessions.push(sessionId); threads.push(threadId)
  return info
}

function spawnOk() {
  const spawn = async (...args: any[]) => {
    spawns.push(args)
    const threadId = args[3].existingThreadId
    const sessionId = `ff-new-${++n}`
    registry.set(sessionId, { sessionId, tmuxName: `ff-new-${n}`, topic: 't', threadId, createdAt: Date.now(), lastActive: 1, listening: false,
      engine: 'claude', sessionType: 'thread_owner', parentId: args[3].carryOver?.parentId ?? null,
      adapter: fakeAdapter({ isAlive: () => true }) } as unknown as SessionInfo)
    registry.setThread(threadId, sessionId)
    sessions.push(sessionId)
    return { name: `ff-new-${n}`, sessionId, threadId, url: '' }
  }
  _setRecoveryDeps({
    doSpawnSession: spawn as any, tryResume: async () => null,
    tryRespawn: ((threadId: string, topic: string, from: string, model: string, extra: any) => spawn(topic, undefined, undefined, { ...extra, existingThreadId: threadId, resurrectFrom: from, model })) as any,
  })
}

const reviveByDeliver = (threadId: string, message = 'resume b4') =>
  handleCLIRequest({ type: 'cli', command: 'deliver', id: `ff-${++n}`, params: { thread: threadId, message, initiator: 'fox', revive: true } } as CLIRequest)
const sendToThread = (from: string, target: string, text = 'BUILT b4 abc123') => executeTool('send_to_thread', { target, type: 'result', text }, from)
const errText = (r: any) => (r.content[0] as { text: string }).text

beforeEach(() => {
  spawns = []; delivered.length = 0
  _setDaemonStartedAtForTesting(0)
  reviveDeps.threadExists = async () => true
  spawnOk()
  ;(gateway as any).send = async (channel: string) => ({ id: 'm', channelId: channel })
  ;(transport as any).deliver = async (to: string, msg: { content: string }) => { delivered.push({ to, content: msg.content }); return { status: 'accepted' } }
})
afterEach(() => {
  _resetRecoveryDeps(); _resetBackoff(); _setDaemonStartedAtForTesting(undefined)
  reviveDeps.threadExists = realThreadExists
  ;(gateway as any).send = saved.send
  ;(transport as any).deliver = saved.deliver
  for (const s of sessions.splice(0)) { registry.delete(s); transport.bridges.delete(s); transport.messageQueues.delete(s) }
  for (const t of threads.splice(0)) { registry.deleteThread(t); threadRegistry.threads.delete(t) }
})

describe('fox replay incidents (red on main until the delivery fix lands)', () => {
  test('D1: an executor killed and then revived by `deliver --revive` still reports to its parent', async () => {
    const pm = seedSession({ name: 'fox', connected: true })
    const exec = seedSession({ name: 'rain', parentId: pm.sessionId })
    await killSession(exec, 'stalled')
    expect(registry.has(exec.sessionId)).toBe(false)

    const res = await reviveByDeliver(exec.threadId)
    expect(res.ok).toBe(true)
    const revivedId = (res.data as any).sessionId as string
    expect(registry.get(revivedId)?.parentId).toBe(pm.sessionId)

    const sent = await sendToThread(revivedId, 'parent')
    expect(sent.isError).toBeFalsy()
    expect(delivered.map(d => d.to)).toContain(pm.sessionId)
  })

  test('D1: a legacy executor that dies keeps its name-matched parent on its history entry', async () => {
    const pm = seedSession({ name: 'fox' })
    const exec = seedSession({ name: 'rain', alive: false })
    exec.initiator = 'fox'
    await killSession(exec, 'crashed', { keepRecord: true })
    expect(threadRegistry.get(exec.threadId)!.sessionHistory[0].parentId).toBe(pm.sessionId)
  })

  test('D1: a legacy executor that reconnects and dies again after its parent is gone keeps the parent its first death recorded', async () => {
    const pm = seedSession({ name: 'fox' })
    const exec = seedSession({ name: 'rain', alive: false })
    exec.initiator = 'fox'
    await killSession(exec, 'crashed', { keepRecord: true })
    markRevived(exec)
    registry.delete(pm.sessionId)
    killsInProgress.delete(exec.sessionId)
    await killSession(exec, 'crashed again', { keepRecord: true })
    const entry = threadRegistry.get(exec.threadId)!.sessionHistory[0]
    expect(entry.endedAt).toBeNumber()
    expect(entry.parentId).toBe(pm.sessionId)
  })

  test('D4: kill_session with the id the spawner was given stops the session now running in that thread', async () => {
    const exec = seedSession({ name: 'dice' })
    const firstId = exec.sessionId
    await killSession(exec, 'revive test')
    const res = await reviveByDeliver(exec.threadId, 'resume')
    const current = (res.data as any).sessionId as string
    expect(current).not.toBe(firstId)

    const killed = await executeTool('kill_session', { session_id: firstId }, 'main')
    expect(killed.isError ? errText(killed) : 'killed').toBe('killed')
    expect(registry.has(current)).toBe(false)
  })

  test.todo('D2: a message flushed to a session that started no turn on it is redelivered (needs a turn-started ack; Claude Code drops pushes during startup, sessions/bridge-transport.ts:217-218)', () => {})
  test.todo('D2: typed prompts wait before Enter and re-check the pane, as agy does (app/pane-probe.ts:146 vs engines/agy-engine.ts:138-151)', () => {})
})
