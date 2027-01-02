// A message held for a signal: that it goes once, only to what it was written for, and that one tab does not lose another's.
import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { overtaken, sentOnce } from '../../app/web-sends.js'
import { withMain } from '../../app/main-down.js'
import { DEFAULT_SESSION_CHANNEL } from '../../infra/config.js'
import { onYouOf, saidAskId } from '../../shared/home-board.js'
import type { BoardResponse } from '../../shared/web-api.js'
import { merged, mustWait, saveChats, savedChats } from '../offline.js'
import { waiting, writtenTo } from '../../shared/waiting.js'
import type { Outgoing } from '../store.js'

const board = (asks: string[], crashed: string[] = []) => ({
  threads: { s1: 'web-1' }, own: ['s1'], crashed, starting: [], mainThread: 'web-main',
  board: { sessions: [], recent: [], longIdle: [], more: 0, onYou: { needs: asks.map(text => ({ text, since: 0, session: { sessionId: 's1', name: 'acorn', url: '' } })) } },
}) as unknown as BoardResponse

const lineage = (settled = true) => ({ settled: () => settled, lastIn: () => 's1', conversationOf: (_: string, id: string) => ({ s1: 'c1', 'before-reboot': 'c1', 'before-the-handoff': 'c0' })[id] })
const why = (...args: Parameters<typeof overtaken>) => { const o = overtaken(...args); return typeof o === 'object' ? o.why : o }

// Guards: a "yes" landing on a question already answered, or in a session other than the one it was written to.
test('a message goes only while its question is open and its session runs', () => {
  const written = { session: 's1', asks: [saidAskId('s1', 'ship it?')] }
  expect(why(board(['ship it?']), 'web-1', written, lineage())).toBeUndefined()
  expect(why(board(['another?']), 'web-1', written, lineage())).toContain('no longer open')
  // Said in other words since, it is the same question.
  const reworded = board(['ship the red one?'])
  reworded.board.onYou!.needs[0]!.askId = written.asks[0]
  expect(why(reworded, 'web-1', written, lineage())).toBeUndefined()
  // Open in another chat is not open here.
  expect(why({ ...board([]), asks: [{ askId: written.asks[0]!, threadId: 'web-2' }] } as unknown as BoardResponse, 'web-1', written, lineage())).toContain('no longer open')
  // Its own earlier message is what closed it.
  expect(why(board([]), 'web-1', written, lineage(), true)).toBeUndefined()
  expect(why(board([], ['s1']), 'web-1', { session: 's1' }, lineage())).toContain('ended')
  expect(why(board([]), 'web-1', { session: 'before-the-handoff' }, lineage())).toContain('ended')
  // Written to a session that had already ended: writing is meant to bring it back.
  expect(why(board([], ['s1']), 'web-1', {}, lineage())).toBeUndefined()
})

// Guards: what hydra says of a session's state sent back as the question a message answers, so it is refused once that clears.
test('a message to a crashed or stuck session still goes once it is restarted, and one that answers a question waits on that', () => {
  const answers = (res: BoardResponse) => waiting(res.board, new Set(res.starting), new Set(res.crashed))[0]!.asks.filter(a => !a.state).map(a => a.text)
  /** The board as hydra makes it of one session, with a row in `state` or none. */
  const made = (of: object, state?: string, crashed: string[] = []) => ({ ...board([], crashed), board: { ...board([]).board,
    ...onYouOf([{ sessionId: 's1', name: 'acorn', url: '', openLines: false, ...of }], () => true, 1), sessions: state ? [{ sessionId: 's1', name: 'acorn', status: { state } }] : [] } }) as unknown as BoardResponse
  const statusNeed = (move: string) => ({ statusNeed: { move, since: 0, kind: 'login_required' as const } }), asking = { openLines: true, progress: { needsYou: ['ship it?'], at: 0 } }
  const crash = answers(made(statusNeed('resume it (it crashed)'), undefined, ['s1']))
  expect(crash).toEqual([])
  expect(why(board([]), 'web-1', { asks: crash }, lineage())).toBeUndefined()
  expect(answers(made(statusNeed('log in'), 'login_required'))).toEqual([])
  expect(answers(made({ ...statusNeed('log in'), ...asking }, 'login_required'))).toEqual(['ship it?'])
  expect(answers(made({ silentSince: 0 }, 'needs_you'))).toEqual([])
  expect(answers(withMain(board([]), 1))).toEqual([])
  expect(answers(board(['ship it?']))).toEqual(['ship it?'])
  // With no needs listed the row's own state stands in, which is no question either.
  const row = { sessionId: 's1', name: 'acorn', holds: true, status: { state: 'working' } }
  expect(answers({ ...board([]), board: { ...board([]).board, sessions: [row] } } as unknown as BoardResponse)).toEqual([])
})

// Guards: what was typed to a crashed session landing in another conversation that runs in its chat by then.
test('a message to a crashed session goes while it is down and once it is back, and to no other', () => {
  const session = writtenTo(board([], ['s1']), 'web-1')
  expect(session).toEqual({ crashed: 's1' })
  expect(why(board([], ['s1']), 'web-1', { session }, lineage())).toBeUndefined()
  const now = (id: string, crashed: string[] = []) => ({ ...board([], crashed), own: [...crashed, id], threads: { s1: 'web-1', [id]: 'web-1' } })
  expect(why(now('before-reboot'), 'web-1', { session }, lineage())).toBeUndefined()
  expect(why(now('before-the-handoff'), 'web-1', { session }, lineage())).toContain('ended')
  expect(why(now('before-the-handoff', ['s1']), 'web-1', { session }, lineage())).toContain('ended')
  // A running one is written to by its id; main comes back as no session the board can name, so its messages carry none.
  expect(writtenTo(board([]), 'web-1')).toBe('s1')
  expect(writtenTo(withMain({ ...board([]), mainThread: DEFAULT_SESSION_CHANNEL }, 1), DEFAULT_SESSION_CHANNEL)).toBeUndefined()
})

// Guards: a reboot turning every held message into "session ended".
test('a session resumed under a new id is the same one, and it is waited for while hydra brings it back', () => {
  expect(why(board([]), 'web-1', { session: 'before-reboot' }, lineage())).toBeUndefined()
  expect(why(board([], ['s1']), 'web-1', { session: 's1' }, lineage(false))).toBe('later')
  // Resumed and not yet connected: it has no conversation to match.
  expect(why({ ...board([]), own: ['new'], threads: { new: 'web-1' }, starting: ['new'] }, 'web-1', { session: 's1' }, lineage())).toBe('later')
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
  // Its word on a message replaces this tab's; a write that changes nothing leaves the list itself, so nothing is written back.
  const failed = { ...out('a'), state: 'failed' } as Outgoing, mine = [out('a')]
  expect(merged(mine, [out('a')], [failed])).toEqual([failed])
  expect(merged(mine, [out('a')], [out('a')])).toBe(mine)
})

// Guards: a second message arriving before the first, which is still out.
test('a new message queues behind one of its chat that is out or held, not behind another chat or a command', () => {
  const out = (extra: Partial<Outgoing>) => [{ key: 'a', thread: 'web-1', text: 'a', state: 'sending', ...extra } as Outgoing]
  expect([mustWait(out({}), 'web-1'), mustWait(out({ state: 'waiting' }), 'web-1'), mustWait(out({ state: 'sent' }), 'web-1'), mustWait(out({ command: true }), 'web-1'), mustWait(out({}), 'web-2')]).toEqual([true, true, false, false, false])
})

// Guards: a stale wait surviving reload from localStorage before loadChat completes or when loadChat fails.
test('saveChats strips live wait alongside working', () => {
  const data = new Map<string, string>()
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v) }, removeItem: (k: string) => { data.delete(k) } } })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { querySelector: () => null } })
  const hydra = { key: (name: string) => `hydra.${name}` } as Parameters<typeof saveChats>[0]
  try {
    saveChats(hydra, { 'web-1': { entries: [], activity: [], pending: null, loaded: true, working: 'otter', wait: { at: 999, why: 'check CI' } } })
    const kept = savedChats(hydra)['web-1']!
    expect([kept.working, kept.wait]).toEqual([undefined, undefined])
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage); else Reflect.deleteProperty(globalThis, 'localStorage')
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument); else Reflect.deleteProperty(globalThis, 'document')
  }
})
