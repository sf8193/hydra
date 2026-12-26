// Guards: a late Interrupt reaching a session that finished or was replaced, a draft kept past its sending or its 30 days, and links lost with their session.
import { expect, test } from 'bun:test'
import { stopTurn } from '../app/web-stop.js'
import { keepEndedProgress } from '../sessions/ended-progress.js'
import type { ThreadMetadata } from '../sessions/registry.js'
import { current } from '../web/drafts.js'

test('a press with nothing to stop does nothing, and is no error', async () => {
  expect(await stopTurn('web-none', 'gone')).toBeUndefined()
  let stopped = 0
  expect(await stopTurn('t', 's', async () => async () => { stopped++ })).toBeUndefined()
  expect(await stopTurn('t', 's', async () => undefined)).toBeUndefined()
  expect(stopped).toBe(1)
})

test('a sent draft and one older than the history are dropped', () => {
  const day = 86_400_000
  expect(Object.keys(current({ sent: { text: '', at: 40 * day }, old: { text: 'x', at: 0 }, kept: { text: 'y', at: 20 * day } }, 40 * day))).toEqual(['kept'])
})

test('a thread keeps the links of every session that ended in it', () => {
  const thread = {} as ThreadMetadata
  keepEndedProgress([], thread, { artifacts: ['https://github.com/o/r/pull/1'] }, 0)
  keepEndedProgress([], thread, { contextLinks: ['https://www.notion.so/x'] }, 0)
  expect(thread.links).toEqual({ artifacts: ['https://github.com/o/r/pull/1'], contextLinks: ['https://www.notion.so/x'] })
})
