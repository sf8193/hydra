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
import { registerProtocol } from '../../sessions/protocol-registry.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const participants = new Set<string>()
registerProtocol('ff-incidents-test', { getByThread: () => false, isParticipant: id => participants.has(id), onReply: () => {}, onDisconnect: () => {}, onReconnect: () => {} })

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
      adapter: fakeAdapter({ isAlive: () => true, stop: async () => ({}), usage: () => null }) } as unknown as SessionInfo)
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
const revivedOccupant = async (name: string, parentId?: string) => {
  const exec = seedSession({ name, parentId })
  await killSession(exec, 'revive test')
  return { exec, current: ((await reviveByDeliver(exec.threadId, 'resume')).data as any).sessionId as string }
}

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

describe('fox replay incidents', () => {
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
    const pm = seedSession({ name: 'owner' })
    const { exec, current } = await revivedOccupant('child', pm.sessionId)
    expect(current).not.toBe(exec.sessionId)
    const out = await executeTool('kill_session', { session_id: exec.sessionId }, pm.sessionId)
    expect(out.isError).toBeFalsy()
    expect(errText(out)).toBe(`killed session ${current}, which had replaced ended session ${exec.sessionId} in its thread`)
    expect(registry.has(current)).toBe(false)
  })

  test('D4: a followed earlier id still may not kill a child that is now a protocol participant', async () => {
    const pm = seedSession({ name: 'owner' })
    const { exec, current } = await revivedOccupant('critic', pm.sessionId)
    participants.add(current)
    try {
      const out = await executeTool('kill_session', { session_id: exec.sessionId }, pm.sessionId)
      expect(out.isError).toBe(true)
      expect(errText(out)).toContain(`cannot kill ${registry.get(current)!.tmuxName} — it is a protocol participant`)
      expect(registry.has(current)).toBe(true)
    } finally { participants.delete(current) }
  })

  test('D4: the spawner may not destroy by the earlier id; the refusal names the live id to destroy with', async () => {
    const pm = seedSession({ name: 'owner' })
    const { exec, current } = await revivedOccupant('keeper', pm.sessionId)
    const deleted: string[] = [], saveDelete = gateway.deleteThread
    ;(gateway as any).deleteThread = async (id: string) => { deleted.push(id) }
    try {
      const out = await executeTool('kill_session', { session_id: exec.sessionId, destroy: true }, pm.sessionId)
      expect(out.isError).toBe(true)
      expect(errText(out)).toContain(`session ${exec.sessionId} ended; its thread now runs ${registry.get(current)!.tmuxName} (id ${current})`)
      expect(registry.has(current)).toBe(true)
      expect(deleted).toEqual([])
    } finally { (gateway as any).deleteThread = saveDelete }
  })

  test.each([['main', false], ['main', true], ['stranger', false], ['stranger', true]] as const)('D4: %s (destroy: %p) by an earlier id is refused, naming the thread occupant it did not spawn', async (who, destroy) => {
    const caller = who === 'main' ? 'main' : seedSession({ name: 'stranger' }).sessionId
    const { exec, current } = await revivedOccupant('kite', seedSession({ name: 'pm' }).sessionId)
    const deleted: string[] = [], saveDelete = gateway.deleteThread
    ;(gateway as any).deleteThread = async (id: string) => { deleted.push(id) }
    try {
      const out = await executeTool('kill_session', { session_id: exec.sessionId, destroy }, caller)
      expect(out.isError).toBe(true)
      expect(errText(out)).toContain(`session ${exec.sessionId} ended; its thread now runs ${registry.get(current)!.tmuxName} (id ${current})`)
      expect(registry.has(current)).toBe(true)
      expect(deleted).toEqual([])
    } finally { (gateway as any).deleteThread = saveDelete }
  })

  test.each([['no parent', false], ['another parent', true]] as const)('D4: the occupant\'s spawner is refused by an earlier id whose history entry names %s', async (_, other) => {
    const pm = seedSession({ name: 'owner' })
    const { exec, current } = await revivedOccupant('swept', pm.sessionId)
    const entry = threadRegistry.get(exec.threadId)!.sessionHistory.find(h => h.sessionId === exec.sessionId)!
    expect(entry.parentId).toBe(pm.sessionId)
    entry.parentId = other ? seedSession({ name: 'other-pm' }).sessionId : undefined
    const out = await executeTool('kill_session', { session_id: exec.sessionId }, pm.sessionId)
    expect(out.isError).toBe(true)
    expect(errText(out)).toContain(`session ${exec.sessionId} ended; its thread now runs`)
    expect(registry.has(current)).toBe(true)
  })

  test('D4: the ended session\'s spawner is refused by its earlier id when the session now in the thread is not its child', async () => {
    const pm = seedSession({ name: 'owner' })
    const { exec, current } = await revivedOccupant('respawned', pm.sessionId)
    registry.get(current)!.parentId = null
    const out = await executeTool('kill_session', { session_id: exec.sessionId }, pm.sessionId)
    expect(out.isError).toBe(true)
    expect(errText(out)).toContain(`session ${exec.sessionId} ended; its thread now runs`)
    expect(registry.has(current)).toBe(true)
  })

  test('D4: a live session_id is killed itself, though its thread history names it too', async () => {
    const exec = seedSession({ name: 'live' })
    const killed = await executeTool('kill_session', { session_id: exec.sessionId }, 'main')
    expect(errText(killed)).toBe(`killed session ${exec.sessionId}`)
    expect(registry.has(exec.sessionId)).toBe(false)
  })

  test('D4: an ended session_id whose thread holds only a kept, ended record names that thread and kills nothing', async () => {
    const { exec, current } = await revivedOccupant('reaped')
    await killSession(registry.get(current)!, 'idle', { keepRecord: true })
    registry.get(current)!.adapter = fakeAdapter({ isAlive: () => false })
    const res = await executeTool('kill_session', { session_id: exec.sessionId }, 'main')
    expect(res.isError).toBe(true)
    expect(errText(res)).toContain(`no session is running in its thread ${exec.threadId}`)
    expect(registry.has(current)).toBe(true)
  })

  test('D4: a session_id no thread history names is not found', async () => {
    const res = await executeTool('kill_session', { session_id: 'ff-never-was' }, 'main')
    expect(res.isError).toBe(true)
    expect(errText(res)).toContain('session not found')
  })

  test('D4: an unknown session_id is not found even when a live thread_id is passed with it', async () => {
    const live = seedSession({ name: 'bystander' })
    const res = await executeTool('kill_session', { session_id: 'ff-never-was', thread_id: live.threadId }, 'main')
    expect(res.isError).toBe(true)
    expect(errText(res)).toContain('session not found')
    expect(registry.has(live.sessionId)).toBe(true)
  })

  test('D4: an ended session_id whose thread has no session running names that thread', async () => {
    const exec = seedSession({ name: 'gone' })
    await killSession(exec, 'done')
    const res = await executeTool('kill_session', { session_id: exec.sessionId }, 'main')
    expect(res.isError).toBe(true)
    expect(errText(res)).toContain(`no session is running in its thread ${exec.threadId}`)
  })

  test.todo('D2: a message flushed to a session that started no turn on it is redelivered (needs a turn-started ack; Claude Code drops pushes during startup, sessions/bridge-transport.ts:217-218)', () => {})
  test.todo('D2: typed prompts wait before Enter and re-check the pane, as agy does (app/pane-probe.ts:146 vs engines/agy-engine.ts:138-151)', () => {})
})
