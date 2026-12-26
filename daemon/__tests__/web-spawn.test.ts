import { expect, test } from 'bun:test'
import { startRequest } from '../../app/spawn-models.js'

// Guards: a model that is not on the list starting a session, and the box reading `spawn x:` as the task instead of as chat does.
test('starts only what was asked for', () => {
  expect(startRequest('fix it', 'gpt-9 --yolo')).toBeString()
  expect(startRequest('fix it', undefined)).toEqual({ topic: 'fix it' })
  expect(startRequest('fix it', 'sonnet')).toMatchObject({ topic: 'fix it', picked: { engine: 'claude' } })
  expect(startRequest('spawn codex: fix it', 'sonnet')).toMatchObject({ topic: 'fix it', picked: { engine: 'codex' } })
  expect(startRequest('spawn: fix it', undefined)).toEqual({ topic: 'fix it' })
  expect(startRequest('spawn haiku:', undefined)).toBeString()
})
