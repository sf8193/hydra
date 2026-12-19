// A send_to_thread that reaches its target is a message to that session: boot recovery's idle clock (the thread's `lastHeard`,
// app/recover-idle.ts) moves. One the gate refuses moves nothing.
import { afterEach, expect, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { transport } from '../../sessions/bridge-transport.js'
import { executeTool } from '../../app/bridge-dispatch.js'
import { registry, threadRegistry } from '../../sessions/registry.js'
import { engines } from '../../sessions/engine-instances.js'
import { _setHydraConfigForTesting } from '../../infra/hydra-config.js'
import type { HydraConfig, Specialist } from '../../config/types.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const spec = (over: Partial<Specialist> = {}): Specialist => ({ id: 'ops', workdir: '/srv/ops', reachableBy: [], sessions: 'shared', maxSessions: 20, renamedFrom: [], restricted: false, ...over }) as Specialist
const configure = (over: Partial<Specialist> = {}): void => _setHydraConfigForTesting({
  operator: 'op', connectors: {}, gateways: {}, slackApps: {}, places: {}, schedules: {}, rules: [],
  people: { op: { id: 'op', addresses: ['discord:100000000000000001'], roles: [], name: 'op' } },
  specialists: { ops: spec(over) },
} as HydraConfig)

const realSend = gateway.send
afterEach(() => {
  ;(gateway as any).send = realSend
  _setHydraConfigForTesting(undefined)
  registry.delete('h1'); threadRegistry.delete('th-h1'); transport.bridges.delete('h1'); transport.messageQueues.delete('h1')
})

function target(): void {
  registry.set('h1', {
    sessionId: 'h1', tmuxName: 'h1-tmux', topic: 't', threadId: 'th-h1', createdAt: Date.now(), lastActive: Date.now(), listening: false, engine: 'claude',
    policy: { specialist: 'ops', restricted: false, id: 'operator' }, sessionType: 'thread_owner', adapter: Object.assign(Object.create(engines.claude), { liveness: () => 'alive' }),
  } as any)
  threadRegistry.set('th-h1', { threadId: 'th-h1', sessionHistory: [], lastHeard: 1 } as any)
  transport.bridges.set('h1', { sessionId: 'h1', socket: { destroyed: false, write: () => true } } as any)
  ;(gateway as any).send = async (c: string) => ({ id: 'm', channelId: c })
}

test('a send_to_thread that reaches its target moves its thread\'s lastHeard', async () => {
  configure(); target()
  const r = await executeTool('send_to_thread', { target: 'h1-tmux', type: 'progress', text: 'hello' }, 'main')
  expect(r.isError).toBeFalsy()
  expect(threadRegistry.get('th-h1')!.lastHeard).toBeGreaterThan(1)
})

test('one the delivery gate refuses moves nothing', async () => {
  configure(); target()
  configure({ restricted: true, tools: ['Read'], mcpServerNames: [] })   // the session's launch policy drifted: refused
  const r = await executeTool('send_to_thread', { target: 'h1-tmux', type: 'progress', text: 'hello' }, 'main')
  expect(r.isError).toBe(true)
  expect(threadRegistry.get('th-h1')!.lastHeard).toBe(1)
})

test('a private send the target does not take (not its child) moves nothing', async () => {
  configure(); target()
  registry.set('h2', { ...registry.get('h1')!, sessionId: 'h2', tmuxName: 'h2-tmux', threadId: 'th-h2' } as any)   // not h1's child
  try {
    const r = await executeTool('send_to_thread', { target: 'h1-tmux', type: 'progress', text: 'hello', visibility: 'private' }, 'h2')
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r)).toContain('private delivery denied')
    expect(threadRegistry.get('th-h1')!.lastHeard).toBe(1)
  } finally { registry.delete('h2') }
})
