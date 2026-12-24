import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { _setHydraConfigForTesting, currentHydraConfig } from '../../infra/hydra-config.js'
import { gateway } from '../../infra/config.js'
import { registry } from '../../sessions/registry.js'
import type { SessionInfo } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { deliveryWait, executeTool } from '../../app/bridge-dispatch.js'
import { killSession } from '../../app/session-lifecycle.js'

process.stderr.write = (() => true) as any

const old = Date.now() - 60_000
const mk = (id: string, name: string, over: Partial<SessionInfo> = {}): SessionInfo => {
  const info = {
    sessionId: id, tmuxName: name, topic: 't', threadId: `${id}-thread`, createdAt: old, lastActive: Date.now(),
    listening: false, engine: 'claude', adapter: { stop: async () => {}, liveness: (i: any) => i.deadAt ? 'dead' : 'alive', isConnected: () => false, usage: () => null }, sessionType: 'thread_owner', ...over,
  } as SessionInfo
  registry.set(id, info)
  return info
}

const sent: string[] = []
const delivered: { to: string; content: string }[] = []
const saved = { send: gateway.send, deliver: transport.deliver }

beforeEach(() => {
  sent.length = 0; delivered.length = 0
  ;(gateway as any).send = async (channel: string) => { sent.push(channel); return { id: 'm', channelId: channel } }
  ;(transport as any).deliver = async (to: string, msg: { content: string }) => { delivered.push({ to, content: msg.content }); return { status: 'accepted' } }
})
afterEach(() => {
  ;(gateway as any).send = saved.send
  ;(transport as any).deliver = saved.deliver
  for (const s of [...registry.values()]) if (s.sessionId.startsWith('hd-')) registry.delete(s.sessionId)
})

const send = (from: string, target: string, type = 'result', extra: Record<string, unknown> = {}) =>
  executeTool('send_to_thread', { target, type, text: 'answer', ...extra }, from)
const errText = (r: any) => (r.content[0] as { text: string }).text

// These tests read the notes a send posts.
beforeEach(() => { _setHydraConfigForTesting({ ...currentHydraConfig(), sessionNotes: 'rolling' }) })

test('target="parent" resolves the caller\'s parent by id; errors with no parent or an ended one', async () => {
  mk('hd-parent', 'hdparent')
  mk('hd-imposter', 'hdparent2')
  mk('hd-child', 'hdchild', { parentId: 'hd-parent', initiator: 'hdparent2' })
  expect((await send('hd-child', 'parent')).isError).toBeFalsy()
  expect(sent).toEqual(['hd-parent-thread', 'hd-child-thread'])
  expect(delivered.map(d => d.to)).toEqual(['hd-parent'])

  mk('hd-orphan', 'hdorphan', { parentId: null })
  expect(errText(await send('hd-orphan', 'parent'))).toContain('has no parent session')
  registry.get('hd-parent')!.deadAt = Date.now()
  expect(errText(await send('hd-child', 'parent'))).toContain('has ended')
})

test('a child\'s death is posted to its parent\'s thread', async () => {
  mk('hd-parent', 'hdparent')
  const child = mk('hd-dead', 'hddead', { parentId: 'hd-parent', originType: 'fork', originFrom: 'hdsrc' })
  await killSession(child, 'phase budget expired')
  expect(sent).toContain('hd-parent-thread')
})

// #1065: the report guard follows sends between a session and its parent.
test('a parent\'s question or result owes a report; the child\'s result or question settles it; progress and strangers do neither', async () => {
  const { _reportsForTesting, _resetReplyGuardForTesting } = await import('../../app/reply-guard.js')
  const owed = () => [..._reportsForTesting().keys()]
  _resetReplyGuardForTesting()
  mk('hd-parent', 'hdparent')
  const child = mk('hd-child', 'hdchild', { parentId: 'hd-parent' })
  mk('hd-other', 'hdother')
  await send('hd-parent', 'hdchild', 'progress')
  expect(owed()).toEqual([])
  await send('hd-parent', 'hdchild', 'question')
  expect(owed()).toEqual(['hd-child'])
  expect(child.reportOwedSince).toBeNumber()
  await send('hd-child', 'parent', 'progress')
  await send('hd-child', 'hdother', 'result')
  await send('hd-other', 'hdchild', 'result')
  expect(owed()).toEqual(['hd-child'])
  await send('hd-child', 'parent', 'result', { visibility: 'private' })
  expect(owed()).toEqual([])
  expect(child.reportOwedSince).toBeUndefined()
  await send('hd-parent', 'hdchild', 'result')
  await send('hd-child', 'hdparent', 'question')
  expect(owed()).toEqual([])
  // A parent's ask the child did not take owes nothing.
  ;(transport as any).deliver = async () => ({ status: 'rejected', reason: 'no', retryable: false })
  await send('hd-parent', 'hdchild', 'question')
  expect(owed()).toEqual([])
  // A child's report is settled when sent, whatever its delivery does.
  ;(transport as any).deliver = async () => ({ status: 'accepted' })
  await send('hd-parent', 'hdchild', 'question')
  ;(transport as any).deliver = () => new Promise(() => {})
  const wait = deliveryWait.ms
  deliveryWait.ms = 10
  await send('hd-child', 'parent', 'result')
  deliveryWait.ms = wait
  expect(owed()).toEqual([])
  // A restricted or write-confined child never owes one (it cannot settle it).
  ;(transport as any).deliver = async () => ({ status: 'accepted' })
  mk('hd-confined', 'hdconfined', { parentId: 'hd-parent', policy: { restricted: false, canOnlyWriteTo: '/tmp/x' } as any })
  await send('hd-parent', 'hdconfined', 'question')
  expect(owed()).toEqual([])
  // A report that fails puts the debt back, from when it was owed.
  ;(transport as any).deliver = async () => ({ status: 'accepted' })
  await send('hd-parent', 'hdchild', 'question')
  const since = child.reportOwedSince
  ;(transport as any).deliver = async () => ({ status: 'rejected', reason: 'no', retryable: false })
  expect((await send('hd-child', 'parent', 'result')).isError).toBe(true)
  expect(owed()).toEqual(['hd-child'])
  expect(child.reportOwedSince).toBe(since)
  _resetReplyGuardForTesting()
})
