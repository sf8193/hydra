// A message that waited for a signal: whether it may still go.
import { expect, test } from 'bun:test'
import type { BoardResponse } from '../../shared/web-api.js'
import { overtaken } from '../offline.js'
import type { Outgoing } from '../store.js'

const board = (asks: string[], crashed: string[] = []) => ({
  threads: { s1: 'web-1' }, own: ['s1'], crashed, starting: [], mainThread: 'web-main',
  board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: { needs: asks.map(text => ({ text, since: 0, session: { sessionId: 's1', name: 'acorn', url: '' } })) } },
}) as unknown as BoardResponse
const out = (extra: Partial<Outgoing>): Outgoing => ({ key: 'k', thread: 'web-1', text: 'yes', state: 'waiting', ...extra })

// Guards: a "yes" landing on a question already answered, or starting an ended session again.
test('a waiting message goes only while its question is open and its session runs', () => {
  expect(overtaken(out({ had: true, on: 'ship it?' }), board(['ship it?']))).toBeUndefined()
  expect(overtaken(out({ had: true, on: 'ship it?' }), board(['another?']))).toContain('answered')
  expect(overtaken(out({ had: true }), board([], ['s1']))).toContain('ended')
  // Written to a session that had already ended: writing is meant to bring it back.
  expect(overtaken(out({}), board([], ['s1']))).toBeUndefined()
})
