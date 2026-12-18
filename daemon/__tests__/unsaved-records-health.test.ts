import { expect, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import { STATE_DIR } from '../../infra/config.js'
import { registry, threadRegistry, unsavedRecordNotices } from '../../sessions/registry.js'
import { handleCLIRequest } from '../../app/cli-handler.js'

test('an unreadable sessions.json is never saved over, and `hydra health` reports it with the file named', async () => {
  writeFileSync(join(STATE_DIR, 'sessions.json'), '{not json')
  const write = process.stderr.write
  process.stderr.write = (() => true) as typeof process.stderr.write
  try {
    await registry.load()
    await threadRegistry.boot(registry)
  } finally { process.stderr.write = write }
  registry.persist()
  expect(readFileSync(join(STATE_DIR, 'sessions.json'), 'utf8')).toBe('{not json')
  expect(registry.saves.notice).toStartWith(`sessions are not being saved: ${join(STATE_DIR, 'sessions.json')} couldn't be read: `)
  expect(unsavedRecordNotices()).toEqual([registry.saves.notice!])
  const served = (await handleCLIRequest({ type: 'cli', command: 'health', id: 'h', params: {} })).data as { unsavedRecords?: string[] }
  expect(served.unsavedRecords).toEqual(unsavedRecordNotices())
})
