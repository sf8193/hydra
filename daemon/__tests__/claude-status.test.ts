import { describe, expect, test, beforeEach, afterEach, setSystemTime, spyOn } from 'bun:test'
import * as fs from 'fs'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { rewrite } from './rewrite.js'
import { blockedReason, liveClaudeStatuses, readClaudeStatus, withOneStatusRead } from '../../engines/claude-status.js'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'claude-status-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const put = (name: string, o: Record<string, unknown>) => writeFileSync(join(dir, name), JSON.stringify(o))
const DEAD_PID = 2 ** 22 + 12345 // beyond pid_max on macOS/Linux defaults

const counting = <T>(fn: (reads: () => number) => T): T => {
  const spy = spyOn(fs, 'readFileSync')
  try { return fn(() => spy.mock.calls.length) } finally { spy.mockRestore() }
}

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
  test('waiting and busy are reported as-is', () => {
    put('1.json', { pid: process.pid, sessionId: 's', status: 'waiting', waitingFor: 'permission prompt', tmux: 'cedar:@5.%9' })
    expect(readClaudeStatus('cedar', dir)).toMatchObject({ status: 'waiting', waitingFor: 'permission prompt' })
    put('1.json', { pid: process.pid, sessionId: 's', status: 'busy', tmux: 'cedar:@5.%9' })
    expect(readClaudeStatus('cedar', dir)?.status).toBe('busy')
    put('1.json', { pid: process.pid, sessionId: 's', status: 'busy', statusUpdatedAt: 42, tmux: 'cedar:@5.%9' })
    expect(readClaudeStatus('cedar', dir)?.statusUpdatedAt).toBe(42)
  })
  test('two live matches for one tmux name are ambiguous -> null; a dead twin does not count', () => {
    put('1.json', { pid: process.pid, sessionId: 'a', status: 'idle', tmux: 'cedar:@5.%9' })
    put('2.json', { pid: process.ppid, sessionId: 'b', status: 'busy', tmux: 'cedar:@5.%10' })
    expect(readClaudeStatus('cedar', dir)).toBeNull()
    rmSync(join(dir, '2.json'))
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

describe('a status file that has not changed', () => {
  const one = (status: string) => put('1.json', { pid: process.pid, sessionId: 's', status, tmux: 'cedar:@5.%9' })
  const settle = () => setSystemTime(new Date(Date.now() + 60_000))
  afterEach(() => { setSystemTime() })

  test('is not read again, and the lookup still finds it', () => {
    one('idle'); settle(); readClaudeStatus('cedar', dir)
    counting(reads => {
      for (let i = 0; i < 3; i++) expect(readClaudeStatus('cedar', dir)?.status).toBe('idle')
      expect(reads()).toBe(0)
    })
  })
  test('rewritten in place at the same length, it is read at the next lookup', () => {
    one('busy'); settle()
    expect(readClaudeStatus('cedar', dir)?.status).toBe('busy')
    rewrite(join(dir, '1.json'), JSON.stringify({ pid: process.pid, sessionId: 's', status: 'idle', tmux: 'cedar:@5.%9' }))
    expect(readClaudeStatus('cedar', dir)?.status).toBe('idle')
  })
  test('caught half written, it is read again though nothing about it changed', () => {
    writeFileSync(join(dir, '1.json'), '{"pid":'); settle()
    counting(reads => { readClaudeStatus('cedar', dir); readClaudeStatus('cedar', dir); expect(reads()).toBe(2) })
  })
  test('replaced by a rename, it is read at the next lookup', () => {
    one('busy'); settle(); readClaudeStatus('cedar', dir)
    put('new.tmp', { pid: process.pid, sessionId: 'after-clear', status: 'busy', tmux: 'cedar:@5.%9' })
    renameSync(join(dir, 'new.tmp'), join(dir, '1.json'))
    expect(readClaudeStatus('cedar', dir)?.sessionId).toBe('after-clear')
  })
  test('deleted, it is gone; a second one makes the name ambiguous at once', () => {
    one('idle'); settle(); readClaudeStatus('cedar', dir)
    put('2.json', { pid: process.ppid, sessionId: 'b', status: 'busy', tmux: 'cedar:@5.%10' })
    expect(readClaudeStatus('cedar', dir)).toBeNull()
    rmSync(join(dir, '1.json'))
    expect(readClaudeStatus('cedar', dir)?.sessionId).toBe('b')
  })
  test('changed a moment ago, it is read again: a coarse change time can hide a second write', () => {
    one('busy')
    counting(reads => { readClaudeStatus('cedar', dir); readClaudeStatus('cedar', dir); expect(reads()).toBe(2) })
  })
  test('a caller that changes its answer does not change the next one', () => {
    one('idle'); settle()
    readClaudeStatus('cedar', dir)!.status = 'busy'
    expect(readClaudeStatus('cedar', dir)?.status).toBe('idle')
  })
})

describe('withOneStatusRead', () => {
  const names = ['a', 'b', 'c', 'd', 'e']
  const seedAll = () => names.forEach((n, i) => put(`${i}.json`, { pid: process.pid, sessionId: `sid-${n}`, status: 'idle', tmux: `${n}:@1.%${i}` }))
  test('a pass reads each file once, however many lookups it makes', () => {
    seedAll()
    counting(reads => {
      // Two lookups a session, as the latest-status poll makes them.
      withOneStatusRead(() => { for (const n of names) { readClaudeStatus(n, dir); liveClaudeStatuses(n, dir) } })
      expect(reads()).toBe(names.length)
    })
  })
  test('a lookup outside the pass reads afresh at once, with no await', () => {
    seedAll()
    counting(reads => {
      expect(withOneStatusRead(() => readClaudeStatus('a', dir)?.status)).toBe('idle')
      put('0.json', { pid: process.pid, sessionId: 'sid-a', status: 'busy', tmux: 'a:@1.%0' })
      expect(readClaudeStatus('a', dir)?.status).toBe('busy')
      expect(reads()).toBe(2 * names.length)
    })
  })
  test('a throw inside the pass still drops the read', () => {
    seedAll()
    expect(() => withOneStatusRead(() => { readClaudeStatus('a', dir); throw new Error('boom') })).toThrow('boom')
    put('0.json', { pid: process.pid, sessionId: 'sid-a', status: 'busy', tmux: 'a:@1.%0' })
    expect(readClaudeStatus('a', dir)?.status).toBe('busy')
  })
  test('a pass inside a pass shares its read, and the outer one drops it', () => {
    seedAll()
    counting(reads => {
      withOneStatusRead(() => { readClaudeStatus('a', dir); withOneStatusRead(() => readClaudeStatus('b', dir)); readClaudeStatus('c', dir) })
      expect(reads()).toBe(names.length)
      readClaudeStatus('a', dir)
      expect(reads()).toBe(2 * names.length)
    })
  })
  test('the pid is checked at each lookup, inside a pass too', () => {
    put('1.json', { pid: process.pid, sessionId: 'sid-a', status: 'idle', tmux: 'cedar:@5.%9' })
    const kill = spyOn(process, 'kill')
    try {
      withOneStatusRead(() => {
        expect(readClaudeStatus('cedar', dir)?.sessionId).toBe('sid-a')
        kill.mockImplementation(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }) })
        expect(readClaudeStatus('cedar', dir)).toBeNull()
      })
    } finally { kill.mockRestore() }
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
