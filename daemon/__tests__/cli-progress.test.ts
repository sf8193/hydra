// `hydra progress`: a session's script sets its own /home progress over the CLI socket, through the one writer set_progress uses.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { handleCLIRequest } from '../../app/cli-handler.js'
import { registry, SessionRegistry } from '../../sessions/registry.js'
import { transport } from '../../sessions/bridge-transport.js'
import { issueSessionToken } from '../../sessions/cli-caller.js'
import { notePendingReply, _pendingForTesting, _resetReplyGuardForTesting } from '../../app/reply-guard.js'
import { isToolAllowed } from '../../sessions/tool-surface.js'
import { STATE_DIR } from '../../infra/config.js'
import './arm-gate.js'

process.stderr.write = (() => true) as any

const GOOD = { in_flight: 'merging', next: 'confirm the merge', needs_you: [] }
let n = 0
const ids: string[] = []

/** A live session with its own token: its bridge is connected, so the daemon takes a caller's token for it. */
function seed() {
  const sessionId = `cp-${Date.now()}-${++n}`
  const { token, hash } = issueSessionToken()
  const info = { sessionId, tmuxName: `${sessionId}-tmux`, threadId: `${sessionId}-thread`, topic: '', engine: 'claude', sessionType: 'thread_owner', createdAt: Date.now(), lastActive: Date.now(), listening: false, sessionTokenHash: hash } as any
  registry.set(sessionId, info)
  transport.set(sessionId, { sessionId, socket: { destroyed: false, write: () => true } } as any)
  ids.push(sessionId)
  return { info, token, sessionId }
}
const progress = (caller: unknown, params: Record<string, unknown>) =>
  handleCLIRequest({ type: 'cli', command: 'progress', id: `p-${++n}`, params, ...(caller !== undefined ? { caller } : {}) })

beforeEach(() => _resetReplyGuardForTesting())
afterEach(() => { for (const id of ids.splice(0)) { registry.delete(id); transport.bridges.delete(id) }; _resetReplyGuardForTesting() })

test('a session\'s token and its own id set its progress, and nothing is posted or answered', async () => {
  const s = seed()
  notePendingReply(s.sessionId, { chat_id: s.info.threadId, message_id: 'q1', user: 'op', user_id: 'u1', ts: '2026-12-18T00:00:00.000Z' })
  s.info.lastReplyId = 'r0'
  const res = await progress({ token: s.token }, { sessionId: s.sessionId, progress: GOOD })
  expect(res).toMatchObject({ ok: true })
  expect(s.info.progress).toMatchObject({ inFlight: 'merging', next: 'confirm the merge', needsYou: [] })
  // The reply bookkeeping is untouched: the message still waits for a reply, and the last reply is the one it was.
  expect([..._pendingForTesting().values()].some(p => p.sessionId === s.sessionId)).toBe(true)
  expect(s.info.lastReplyId).toBe('r0')
})

test('it takes the same overview as set_progress, move_url included', async () => {
  const s = seed()
  const overview = { lead: 'one to merge', items: [{ key: 'PR-1', name: 'The change', move: 'merge', holder: 'you', move_url: 'https://example.com/pr/1' }] }
  expect(await progress({ token: s.token }, { sessionId: s.sessionId, progress: { ...GOOD, overview } })).toMatchObject({ ok: true })
  expect(s.info.progress?.overview?.items[0]).toMatchObject({ key: 'PR-1', move: 'merge', moveUrl: 'https://example.com/pr/1' })
})

test('refused, with the old progress kept: no token, a wrong token, another session\'s id under this token, the operator\'s shell, main', async () => {
  const a = seed(), b = seed()
  a.info.progress = { inFlight: 'old', next: 'old next', needsYou: [], at: 1, needsSeen: {} }
  const before = JSON.stringify(a.info.progress)
  const cases: [string, unknown, Record<string, unknown>, RegExp][] = [
    ['no token (a session environment without one)', { inSession: true }, { sessionId: a.sessionId, progress: GOOD }, /can't tell which session/],
    ['a token no session holds', { token: 'not-a-token' }, { sessionId: a.sessionId, progress: GOOD }, /belongs to no session/],
    ['b\'s id under a\'s token', { token: a.token }, { sessionId: b.sessionId, progress: GOOD }, /token is not that session's/],
    ['a\'s id under b\'s token', { token: b.token }, { sessionId: a.sessionId, progress: GOOD }, /token is not that session's/],
    ['a token with no id', { token: a.token }, { progress: GOOD }, /token is not that session's/],
    ['the operator\'s shell', undefined, { sessionId: a.sessionId, progress: GOOD }, /not a session/],
    ['main', { token: a.token }, { sessionId: 'main', progress: GOOD }, /token is not that session's/],
  ]
  for (const [label, caller, params, why] of cases) {
    const res = await progress(caller, params)
    expect(res.ok, label).toBe(false)
    expect(res.error, label).toMatch(why)
  }
  expect(JSON.stringify(a.info.progress)).toBe(before)
  expect(b.info.progress).toBeUndefined()
})

test('a bad or null progress is refused with its reason, and the old one stays', async () => {
  const s = seed()
  expect(await progress({ token: s.token }, { sessionId: s.sessionId, progress: GOOD })).toMatchObject({ ok: true })
  const kept = JSON.stringify(s.info.progress)
  for (const bad of [null, undefined, 'text', { in_flight: 1, next: 'n' }, { in_flight: '', next: '', needs_you: [] }]) {
    const res = await progress({ token: s.token }, { sessionId: s.sessionId, ...(bad !== undefined && { progress: bad }) })
    expect(res.ok).toBe(false)
    expect(res.error).toMatch(/^progress not changed: \S/)
  }
  expect(JSON.stringify(s.info.progress)).toBe(kept)
})

// Guards: the write waiting on reply's 2 s debounce, so a script's last write is lost to a restart right after it.
test('the progress is in sessions.json when the answer comes, and a registry loaded from it (a restart) has it', async () => {
  const s = seed()
  const res = await progress({ token: s.token }, { sessionId: s.sessionId, progress: GOOD })
  expect(res.ok).toBe(true)
  const saved = JSON.parse(readFileSync(join(STATE_DIR, 'sessions.json'), 'utf8')).find((r: any) => r.sessionId === s.sessionId)
  expect(saved.progress).toMatchObject({ inFlight: 'merging', next: 'confirm the merge' })
  const reloaded = new SessionRegistry().get(s.sessionId)
  expect(reloaded?.progress).toMatchObject({ inFlight: 'merging', next: 'confirm the merge', needsYou: [] })
})

// Guards: the CLI as a way round the tool gate: a session kind not given set_progress setting it here.
test('a kind of session that may not call set_progress is refused, though its token and id are its own', async () => {
  const s = seed()
  s.info.sessionType = 'master_orchestrator'
  expect(isToolAllowed(s.sessionId, 'set_progress')).toBe(false)
  const res = await progress({ token: s.token }, { sessionId: s.sessionId, progress: GOOD })
  expect(res).toMatchObject({ ok: false, error: 'progress not changed: set_progress is not available to this session' })
  expect(s.info.progress).toBeUndefined()
  s.info.sessionType = 'thread_owner'
  expect(await progress({ token: s.token }, { sessionId: s.sessionId, progress: GOOD })).toMatchObject({ ok: true })
})
