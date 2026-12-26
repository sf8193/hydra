import { expect, spyOn, test } from 'bun:test'
import { runHomeSpawnAction } from '../../app/home-actions.js'
import * as lifecycle from '../../app/session-lifecycle.js'
import { startRequest } from '../../app/spawn-models.js'

// Guards: the box reading `spawn x:` as the task instead of as chat does.
test('reads a typed spawn as chat does', () => {
  expect(startRequest('fix it')).toEqual({ topic: 'fix it' })
  expect(startRequest('spawn codex: fix it')).toMatchObject({ topic: 'fix it', picked: { engine: 'codex' } })
  expect(startRequest('spawn: fix it')).toEqual({ topic: 'fix it', picked: { typed: true } })
  expect(startRequest('spawn haiku:')).toBeString()
})

// Guards: a typed spawn's task being read again as a template, which chat never does.
test('a typed spawn starts no template', async () => {
  const asked: [string, Record<string, unknown>][] = []
  const spy = spyOn(lifecycle, 'doSpawnSession').mockImplementation((async (topic: string, _c: unknown, _m: unknown, opts: Record<string, unknown>) => { asked.push([topic, opts]); throw new Error('stop here') }) as any)
  try {
    const start = startRequest('spawn neon: review: fix')
    if (typeof start !== 'string') await runHomeSpawnAction(start.topic, 'u', start.picked)
    expect(asked.map(([topic, o]) => [topic, o.engine, o.mode])).toEqual([['review: fix', 'agy', undefined]])
  } finally { spy.mockRestore() }
})
