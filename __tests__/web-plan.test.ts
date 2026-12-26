// Guards: a checklist that lies: dropped by a reply that left it out, taken from a bad list, or shown as fresh after the session moved on.
import { expect, test } from 'bun:test'
import { keepPlan } from '../app/plan.js'
import { codexStaticTools } from '../engines/bridge-tools.js'
import { buildInitialPrompt } from '../app/lifecycle/spawn-stages.js'
import { threadRegistry } from '../sessions/registry.js'
import { atRest, planCount } from '../shared/plan.js'
import { discord } from '../shared/gateways/discord.js'

discord.drawsChats = true   // as web's entry: what only a page reads is kept

const own = { threadId: 'plan-thread', sessionType: 'thread_owner' as const }
const plan = () => threadRegistry.get(own.threadId)!.plan

test('a list is kept until another is sent, and keeps the time it was', () => {
  const spawn = (continuesThread: boolean) => threadRegistry.recordSpawn(own.threadId, { topic: 't', respawnCount: 0, sessionId: 's', tmuxName: 'n', originType: 'spawn', continuesThread } as any)
  spawn(false)
  expect(keepPlan(own, [{ step: 'a', state: 'done' }, { step: 'b', state: 'now' }], 1)).toBeUndefined()
  expect(planCount(plan()!.steps)).toBe('1 of 2')
  keepPlan(own, undefined, 2)
  keepPlan(own, null, 2)
  expect(keepPlan(own, [{ step: 'a', state: 'finished' }], 3)).toStartWith('plan not kept')
  keepPlan({ ...own, sessionType: 'thread_guest' }, [], 4)
  expect([plan()!.at, plan()!.steps.length]).toEqual([1, 2])
  // Guards: a resume or a respawn, which go on with the thread's work, dropping the list; another's start keeping it.
  spawn(true)
  expect(plan()).toBeDefined()
  spawn(false)
  expect(plan()).toBeUndefined()
  keepPlan(own, [{ step: 'c', state: 'left' }], 5)
  keepPlan(own, [], 6)
  expect(plan()).toBeUndefined()
})

// Guards: a step shown under way in a session that waits or has finished.
test('at rest no step is under way', () => {
  expect(atRest([{ step: 'a', state: 'now' }], true)).toEqual([{ step: 'a', state: 'left' }])
  expect(atRest([{ step: 'a', state: 'now' }], false)).toEqual([{ step: 'a', state: 'now' }])
})

// Guards: a guest, or a newcomer to an ended thread, told to keep a list that is not theirs.
test('only a start that goes on with the thread is told its list', () => {
  threadRegistry.get(own.threadId)!.plan = { steps: [{ step: 'the owner step', state: 'now' }], at: 1 }
  const told = (continuesThread: boolean, isResume = false) => buildInitialPrompt({ sessionId: 's', tmuxName: 'n', threadId: own.threadId, topic: 't', engine: 'claude', effectiveCwd: '/tmp', isHandoff: false, isFork: false, isResurrect: false, isResume, continuesThread, opts: {} }).prompt.includes('the owner step')
  expect([told(true), told(false), told(true, true)]).toEqual([true, false, false])
})

// Guards: Codex and Antigravity, whose tools are listed by their own sidecar at launch, left with no field to send.
test('the sidecar\'s tools carry the checklist only when the launch says so', () => {
  const field = 'plan":{"type":"array"'
  expect([JSON.stringify(codexStaticTools(false, true)).split(field).length - 1, JSON.stringify(codexStaticTools(false, false)).includes(field)]).toEqual([2, false])
})

// Guards: a specialist restarted fresh told to keep the old conversation's list.
test('a fresh restart drops the list', () => {
  threadRegistry.recordSpawn(own.threadId, { topic: 't', respawnCount: 0, sessionId: 'old', tmuxName: 'n', originType: 'spawn', continuesThread: true } as any)
  threadRegistry.get(own.threadId)!.plan = { steps: [{ step: 'a', state: 'now' }], at: 1 }
  expect(threadRegistry.markRestartedFresh(own.threadId, 'old')).toBe(true)
  expect(plan()).toBeUndefined()
})
