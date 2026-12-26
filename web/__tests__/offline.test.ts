// A message held for a signal: that it goes once, only to what it was written for, and that one tab does not lose another's.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { overtaken, sentOnce } from '../../app/web-sends.js'
import type { BoardResponse } from '../../shared/web-api.js'
import { merged } from '../offline.js'
import type { Outgoing } from '../store.js'

const board = (asks: string[], crashed: string[] = []) => ({
  threads: { s1: 'web-1' }, own: ['s1'], crashed, starting: [], mainThread: 'web-main',
  board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: { needs: asks.map(text => ({ text, since: 0, session: { sessionId: 's1', name: 'acorn', url: '' } })) } },
}) as unknown as BoardResponse

// Guards: a "yes" landing on a question already answered, or in a session other than the one it was written to.
test('a message goes only while its question is open and its session runs', () => {
  const written = { session: 's1', asks: ['ship it?'] }
  expect(overtaken(board(['ship it?']), 'web-1', written)).toBeUndefined()
  expect(overtaken(board(['another?']), 'web-1', written)).toContain('no longer open')
  expect(overtaken(board([], ['s1']), 'web-1', { session: 's1' })).toContain('ended')
  expect(overtaken(board(['ship it?']), 'web-1', { session: 'before-the-handoff' })).toContain('ended')
  // Written to a session that had already ended: writing is meant to bring it back.
  expect(overtaken(board([], ['s1']), 'web-1', {})).toBeUndefined()
})

// Guards: a restart of hydra sending a held message a second time.
test('a sent key is still known after a restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sent-'))
  sentOnce(join(dir, 'sent.json')).put('web-1 k', '7')
  expect(sentOnce(join(dir, 'sent.json')).get('web-1 k')).toBe('7')
  rmSync(dir, { recursive: true })
})

// Guards: one tab's write erasing a message another tab holds, or bringing back one it dropped.
test('another tab\'s additions and removals are taken, and this tab\'s own are kept', () => {
  const out = (key: string) => ({ key, thread: 'web-1', text: key, state: 'waiting' }) as Outgoing
  expect(merged([out('a'), out('mine')], [out('a')], [out('theirs')]).map(o => o.key)).toEqual(['mine', 'theirs'])
})
