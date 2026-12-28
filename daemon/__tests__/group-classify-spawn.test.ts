import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { gateway } from '../../infra/config.js'
import { groupClassifyRunner } from '../../engines/group-classify.js'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { doSpawnSession } from '../../app/session-lifecycle.js'
import { registry, threadRegistry, type SpawnOpts } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { engines } from '../../sessions/engine-instances.js'
import { _resetReplyGuardForTesting } from '../../app/reply-guard.js'
import { withFakeTmux, type FakeTmux } from './fake-tmux.js'

process.stderr.write = (() => true) as any

const fakeClaude = {
  provider: 'claude', channel: 'bridge',
  launch: async () => ({ provider: 'claude', model: 'claude-x', identity: { claudeSessionId: 'c1' } }),
  stop: async () => ({ status: 'stopped' }), liveness: () => 'dead', surface: () => null,
}
const orig: Record<string, any> = {}
let fake: FakeTmux

beforeAll(() => {
  fake = withFakeTmux()
  orig.claude = engines.claude; orig.send = gateway.send; orig.fetchChannel = gateway.fetchChannel
  orig.getThreadUrl = gateway.getThreadUrl; orig.createThread = gateway.createThread; orig.has = transport.has; orig.sendOrQueue = transport.sendOrQueue
  orig.persist = registry.persist; orig.tpersist = threadRegistry.persist; orig.cwd = process.env.SPAWN_CWD
  engines.claude = fakeClaude as any
  ;(gateway as any).send = async (c: string) => ({ id: 'anchor-1', channelId: c })
  ;(gateway as any).createThread = async () => ({ id: `thread-${++threads}` })
  ;(gateway as any).fetchChannel = async (id: string) => ({ isThread: id !== 'P', isDM: false, parentId: 'P' })
  ;(gateway as any).getThreadUrl = async () => 'https://x/thread'
  ;(transport as any).has = () => false
  ;(transport as any).sendOrQueue = () => {}
  ;(registry as any).persist = () => {}
  ;(threadRegistry as any).persist = () => { saves++ }
  process.env.SPAWN_CWD = process.cwd()
  _resetReplyGuardForTesting()
})

afterAll(() => {
  engines.claude = orig.claude
  for (const k of ['send', 'fetchChannel', 'getThreadUrl', 'createThread'] as const) (gateway as any)[k] = orig[k]
  ;(transport as any).has = orig.has; (transport as any).sendOrQueue = orig.sendOrQueue
  ;(registry as any).persist = orig.persist; (threadRegistry as any).persist = orig.tpersist
  if (orig.cwd === undefined) delete process.env.SPAWN_CWD; else process.env.SPAWN_CWD = orig.cwd
  _resetReplyGuardForTesting()
  fake.restore()
})

const realRun = groupClassifyRunner.run
const base = currentHydraConfig()
const config = (groups = [{ id: 'ops', label: 'Ops' }, { id: 'mine', label: 'Mine', paths: ['/nowhere'] }]) => _setHydraConfigForTesting({ ...base, groups })
let calls = 0
let threads = 0
let redraws = 0
let saves = 0
let answer: (reply: string) => void

/** Spawns with a model that answers only when the test says. */
async function spawned(opts: SpawnOpts = {}) {
  calls = 0; redraws = 0
  groupClassifyRunner.run = () => { calls++; return new Promise(r => { answer = r }) }
  ;(gateway as any).page = { redraw: () => { redraws++ } }
  const r = await doSpawnSession('t', 'P', 'm', { initiator: 'sam', ...opts })
  saves = 0   // the spawn's own writes are not the guess's
  return { ...r, meta: threadRegistry.get(r.threadId)!, end: () => registry.delete(r.sessionId) }
}
const settle = () => new Promise(r => setTimeout(r, 0))

const realPage = (gateway as any).page
afterEach(() => { groupClassifyRunner.run = realRun; (gateway as any).page = realPage; _setHydraConfigForTesting(base) })

// Guards: the guess not stored, or the spawn waiting on the model (spawned() returns before the answer).
test('a new root chat no rule places stores the guess and redraws', async () => {
  config()
  const s = await spawned()
  expect(calls).toBe(1)
  answer('ops'); await settle()
  expect(s.meta.inferredGroup).toBe('ops')
  expect(saves).toBe(1)
  expect(redraws).toBe(1)
  s.end()
})

// Guards: a late answer overriding the operator's move, or naming a group since removed.
test.each([['moved', 'mine'], ['moved to Other', ''], ['group removed', undefined]] as const)('%s while the model ran: nothing stored', async (_, moved) => {
  config()
  const s = await spawned()
  if (moved === undefined) config([{ id: 'other-one', label: 'O' }, { id: 'x', label: 'X' }])
  else s.meta.group = moved
  answer('ops'); await settle()
  expect(s.meta.inferredGroup).toBeUndefined()
  expect(saves).toBe(0)
  expect(redraws).toBe(0)
  s.end()
})

// Guards: a model call for a chat that is a child, restarted, throwaway, hidden, a guest, already placed, or with nothing to sort into.
test.each<[string, SpawnOpts, boolean?]>([
  ['child', { parentId: 'parent' }],
  ['fresh restart in its thread', { existingThreadId: '123456789012345678' }],
  ['ephemeral', { ephemeral: true }],
  ['quiet', { quiet: true }],
  ['guest', { sessionType: 'thread_guest' }],
  ['placed by folder', { cwd: process.cwd() }, true],
  ['no groups', {}, false],
])('%s: no model call', async (_, opts, placed) => {
  if (placed === false) _setHydraConfigForTesting(base)
  else config(placed ? [{ id: 'here', label: 'Here', paths: [process.cwd()] }] : undefined)
  const s = await spawned(opts)
  expect(calls).toBe(0)
  s.end()
})
