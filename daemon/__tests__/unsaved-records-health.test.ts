import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { registry, threadRegistry, unsavedRecordNotices } from '../../sessions/registry.js'
import { handleCLIRequest } from '../../app/cli-handler.js'

test('unreadable sessions.json and threads.json are never saved over, and `hydra health` reports each with its file named', async () => {
  writeFileSync(join(STATE_DIR, 'sessions.json'), '{not json')
  writeFileSync(join(STATE_DIR, 'threads.json'), '{not json')
  const write = process.stderr.write
  process.stderr.write = (() => true) as typeof process.stderr.write
  try {
    await registry.load()
    await threadRegistry.boot(registry)
  } finally { process.stderr.write = write }
  registry.persist()
  threadRegistry.persist()
  expect(readFileSync(join(STATE_DIR, 'sessions.json'), 'utf8')).toBe('{not json')
  expect(readFileSync(join(STATE_DIR, 'threads.json'), 'utf8')).toBe('{not json')
  expect(registry.saves.notice).toStartWith(`Sessions are not being saved. ${join(STATE_DIR, 'sessions.json')} couldn't be loaded (`)
  expect(threadRegistry.saves.notice).toStartWith(`Threads are not being saved. ${join(STATE_DIR, 'threads.json')} couldn't be loaded (`)
  expect(unsavedRecordNotices()).toEqual([registry.saves.notice!, threadRegistry.saves.notice!])
  const served = (await handleCLIRequest({ type: 'cli', command: 'health', id: 'h', params: {} })).data as { unsavedRecords?: string[] }
  expect(served.unsavedRecords).toEqual(unsavedRecordNotices())
})
