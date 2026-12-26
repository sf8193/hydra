import { expect, spyOn, test } from 'bun:test'
import { runHomeSpawnAction } from '../../app/home-actions.js'
import * as lifecycle from '../../app/session-lifecycle.js'
import { startRequest } from '../../app/spawn-models.js'

// Guards: a model that is not on the list starting a session, and the box reading `spawn x:` as the task instead of as chat does.
test('starts only what was asked for', () => {
  expect(startRequest('fix it', 'gpt-9 --yolo')).toBeString()
  expect(startRequest('fix it', undefined)).toEqual({ topic: 'fix it' })
  expect(startRequest('fix it', 'sonnet')).toMatchObject({ topic: 'fix it', picked: { engine: 'claude' } })
  expect(startRequest('spawn codex: fix it', 'sonnet')).toMatchObject({ topic: 'fix it', picked: { engine: 'codex' } })
  expect(startRequest('spawn: fix it', undefined)).toEqual({ topic: 'fix it', picked: { typed: true } })
  expect(startRequest('spawn haiku:', undefined)).toBeString()
})

// Guards: the picker overriding what the text chose, and a typed spawn's task being read again as a template.
test('the text wins over the picker', async () => {
  const asked: [string, Record<string, unknown>][] = []
  const spy = spyOn(lifecycle, 'doSpawnSession').mockImplementation((async (topic: string, _c: unknown, _m: unknown, opts: Record<string, unknown>) => { asked.push([topic, opts]); throw new Error('stop here') }) as any)
  try {
    for (const [text, model] of [['fix --codex', 'sonnet'], ['spawn neon: review: fix', undefined]] as const) {
      const start = startRequest(text, model)
      if (typeof start !== 'string') await runHomeSpawnAction(start.topic, 'u', start.picked)
    }
    expect(asked.map(([topic, o]) => [topic, o.engine, o.mode])).toEqual([['fix', 'codex', undefined], ['review: fix', 'agy', undefined]])
    expect(asked[0]![1].model).toBeUndefined()
  } finally { spy.mockRestore() }
})
