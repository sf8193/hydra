// A chat's group survives a restart as stored: '' (moved to none) must not come back as never moved.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SessionRegistry, ThreadRegistry, type ThreadMetadata } from '../../sessions/registry.js'

test('group and inferredGroup round-trip through threads.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'thread-group-'))
  const registryAt = () => {
    const threads = new ThreadRegistry()
    ;(threads as unknown as { threadsFile: string }).threadsFile = join(dir, 'threads.json')
    return threads
  }
  const thread: ThreadMetadata = { threadId: 't', topic: 't', respawnCount: 0, createdAt: 1, lastActive: 1, totalMessages: 0, parentChannelId: 'p', sessionHistory: [], group: '', inferredGroup: 'web' }
  registryAt().set('t', thread)
  const loaded = registryAt()
  loaded.boot({ values: () => [][Symbol.iterator]() } as unknown as SessionRegistry)
  expect(loaded.get('t')).toMatchObject({ group: '', inferredGroup: 'web' })
  rmSync(dir, { recursive: true, force: true })
})
