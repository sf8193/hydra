// Guards: a checklist that lies: dropped by a reply that left it out, taken from a bad list, or shown as fresh after the session moved on.
import { expect, test } from 'bun:test'
import { keepPlan } from '../app/plan.js'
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
