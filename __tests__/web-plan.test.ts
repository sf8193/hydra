// Guards: a checklist that lies: dropped by a reply that left it out, taken from a bad list, or shown as fresh after the session moved on.
import { expect, test } from 'bun:test'
import { keepPlan } from '../app/plan.js'
import { threadRegistry } from '../sessions/registry.js'
import { planCount } from '../shared/plan.js'
import { discord } from '../shared/gateways/discord.js'

discord.drawsChats = true   // as web's entry: what only a page reads is kept

const own = { threadId: 'plan-thread', sessionType: 'thread_owner' as const }
const plan = () => threadRegistry.get(own.threadId)!.plan

test('a list is kept until another is sent, marked old once progress goes on without it', () => {
  threadRegistry.recordSpawn(own.threadId, { topic: 't', respawnCount: 0, sessionId: 's', tmuxName: 'n', originType: 'spawn', continuesThread: false } as any)
  expect(keepPlan(own, [{ step: 'a', state: 'done' }, { step: 'b', state: 'now' }], 1)).toBeUndefined()
  expect([planCount(plan()!.steps), plan()!.stale]).toEqual(['1 of 2', undefined])
  keepPlan(own, undefined, 2)
  expect([plan()!.at, plan()!.stale]).toEqual([1, true])
  expect(keepPlan(own, [{ step: 'a', state: 'finished' }], 3)).toStartWith('plan not kept')
  keepPlan({ ...own, sessionType: 'thread_guest' }, [], 4)
  expect(plan()!.steps).toHaveLength(2)
  keepPlan(own, [{ step: 'c', state: 'left' }], 5)
  expect(plan()).toEqual({ steps: [{ step: 'c', state: 'left' }], at: 5 })
  keepPlan(own, [], 6)
  expect(plan()).toBeUndefined()
})
