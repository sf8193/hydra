import { describe, expect, test, beforeEach, afterEach, spyOn } from 'bun:test'
import * as fs from 'fs'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { blockedReason, liveClaudeStatuses, readClaudeStatus } from '../../engines/claude-status.js'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'claude-status-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const put = (name: string, o: Record<string, unknown>) => writeFileSync(join(dir, name), JSON.stringify(o))
const DEAD_PID = 2 ** 22 + 12345 // beyond pid_max on macOS/Linux defaults

describe('readClaudeStatus', () => {
  test('finds the file by tmux name, not pid', () => {
    put('1.json', { pid: process.pid, sessionId: 'sid-a', status: 'idle', tmux: 'cedar:@5.%9', updatedAt: 1 })
    expect(readClaudeStatus('cedar', dir)).toEqual({ sessionId: 'sid-a', status: 'idle' })
  })
  test('other tmux names do not match; prefix is not enough', () => {
    put('1.json', { pid: process.pid, sessionId: 'sid-a', status: 'idle', tmux: 'cedar2:@5.%9' })
    expect(readClaudeStatus('cedar', dir)).toBeNull()
  })
  test('dead pid (kill -9 leftover) is ignored', () => {
    put('1.json', { pid: DEAD_PID, sessionId: 'sid-a', status: 'idle', tmux: 'cedar:@5.%9' })
    expect(readClaudeStatus('cedar', dir)).toBeNull()
  })
  // One folder per test: a folder is read once per synchronous run, so a rewrite in the same run would not be seen.
  test('waiting is reported as-is, with its reason', () => {
    put('1.json', { pid: process.pid, sessionId: 's', status: 'waiting', waitingFor: 'permission prompt', tmux: 'cedar:@5.%9' })
    expect(readClaudeStatus('cedar', dir)).toMatchObject({ status: 'waiting', waitingFor: 'permission prompt' })
  })
  test('busy is reported as-is', () => {
    put('1.json', { pid: process.pid, sessionId: 's', status: 'busy', tmux: 'cedar:@5.%9' })
    expect(readClaudeStatus('cedar', dir)?.status).toBe('busy')
  })
  test('statusUpdatedAt is passed through', () => {
    put('1.json', { pid: process.pid, sessionId: 's', status: 'busy', statusUpdatedAt: 42, tmux: 'cedar:@5.%9' })
    expect(readClaudeStatus('cedar', dir)?.statusUpdatedAt).toBe(42)
  })
  test('two live matches for one tmux name are ambiguous -> null', () => {
    put('1.json', { pid: process.pid, sessionId: 'a', status: 'idle', tmux: 'cedar:@5.%9' })
    put('2.json', { pid: process.ppid, sessionId: 'b', status: 'busy', tmux: 'cedar:@5.%10' })
    expect(readClaudeStatus('cedar', dir)).toBeNull()
  })
  test('a dead twin does not count', () => {
    put('1.json', { pid: process.pid, sessionId: 'a', status: 'idle', tmux: 'cedar:@5.%9' })
    put('3.json', { pid: DEAD_PID, sessionId: 'c', status: 'busy', tmux: 'cedar:@5.%10' })
    expect(readClaudeStatus('cedar', dir)?.sessionId).toBe('a')
  })
  test('missing dir, junk json, missing fields -> null', () => {
    expect(readClaudeStatus('cedar', join(dir, 'nope'))).toBeNull()
    writeFileSync(join(dir, 'x.json'), '{not json')
    put('y.json', { pid: process.pid, tmux: 'cedar:@5.%9' })
    put('z.json', { pid: process.pid, sessionId: 's', status: 'idle' })
    expect(readClaudeStatus('cedar', dir)).toBeNull()
  })
})

describe('one read of the folder per synchronous run', () => {
  const tick = () => new Promise<void>(r => setTimeout(r, 0))
  test('a pass over every session reads each file once; after an await it reads again', async () => {
    const names = ['a', 'b', 'c', 'd', 'e']
    names.forEach((n, i) => put(`${i}.json`, { pid: process.pid, sessionId: `sid-${n}`, status: 'idle', tmux: `${n}:@1.%${i}` }))
    const reads = spyOn(fs, 'readFileSync')
    try {
      // Two lookups per session, as the latest-status poll makes them.
      for (const n of names) { readClaudeStatus(n, dir); liveClaudeStatuses(n, dir) }
      expect(reads.mock.calls.length).toBe(names.length)
      put('0.json', { pid: process.pid, sessionId: 'sid-a', status: 'busy', tmux: 'a:@1.%0' })
      await tick()
      expect(readClaudeStatus('a', dir)?.status).toBe('busy')
      expect(reads.mock.calls.length).toBe(2 * names.length)
    } finally { reads.mockRestore() }
  })
  test('the pid is checked at each lookup, not when the folder was read', async () => {
    // A pid that dies between the folder read and a lookup is not reported live: the read keeps the pid, the lookup asks.
    put('1.json', { pid: process.pid, sessionId: 'sid-a', status: 'idle', tmux: 'cedar:@5.%9' })
    const alive = spyOn(process, 'kill')
    try {
      expect(readClaudeStatus('cedar', dir)?.sessionId).toBe('sid-a')
      alive.mockImplementation(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }) })
      expect(readClaudeStatus('cedar', dir)).toBeNull()
    } finally { alive.mockRestore() }
  })
})

describe('blockedReason', () => {
  const st = (o: Record<string, unknown>) => ({ sessionId: 's', status: 'waiting', ...o })
  test('passes the raw reason through, unknown values included', () => {
    expect(blockedReason(st({ waitingFor: 'permission prompt' }))).toBe('permission prompt')
    expect(blockedReason(st({ waitingFor: 'some future state' }))).toBe('some future state')
  })
  test('null unless status is waiting (or unreadable)', () => {
    expect(blockedReason(st({ status: 'busy', waitingFor: 'stale' }))).toBeNull()
    expect(blockedReason(null)).toBeNull()
  })
  test('waiting with no reason says "waiting"', () => {
    expect(blockedReason(st({}))).toBe('waiting')
    expect(blockedReason(st({ waitingFor: '`\n ' }))).toBe('waiting')
  })
  test('strips backticks/newlines and caps length', () => {
    expect(blockedReason(st({ waitingFor: 'a`b\nc' }))).toBe('a b c')
    expect(blockedReason(st({ waitingFor: 'x'.repeat(500) }))?.length).toBe(120)
    expect(blockedReason(st({ waitingFor: '😀'.repeat(200) }))).toBe('😀'.repeat(120))
    expect(blockedReason(st({ waitingFor: 'a\u202eb\x1b[31mc' }))).toBe('a b [31mc')
  })
})
