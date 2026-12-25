// `hydra progress-log`: reads day files, filters by time, session, key (including `for`), holder and limit, prints table or JSONL, refuses confined sessions.
import { describe, test, expect, beforeEach, afterEach, setSystemTime } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { answeredChange, progressEntryLine, progressLogDir, type ProgressChange } from '../../shared/progress-log.js'
import { dayOf } from '../../shared/day-files.js'
import { progressLogCommand, readProgressLog } from '../progress-log.js'

const NOW = Date.UTC(2026, 11, 25, 19, 0, 0)
const HOUR = 3_600_000
let dir: string

function put(ms: number, session: string, change: ProgressChange) {
  mkdirSync(progressLogDir(dir), { recursive: true, mode: 0o700 })
  const line = progressEntryLine({ session, sessionId: `sid-${session}`, threadId: `tid-${session}` }, change, ms)
  writeFileSync(join(progressLogDir(dir), `${dayOf(ms)}.jsonl`), line + '\n', { flag: 'a', mode: 0o600 })
}

beforeEach(() => {
  setSystemTime(NOW)
  dir = mkdtempSync(join(tmpdir(), 'hydra-progress-log-'))
  put(NOW - 48 * HOUR, 'lead', { key: 'CASE-42', name: 'Checkout', builder: 'alpha', holder: { from: 'new', to: { external: 'alpha' } }, phase: { to: ['investigating'] }, move: { to: 'Reproduce' } })
  put(NOW - 3 * HOUR, 'alpha', { key: 'alpha', turn: true, for: [{ session: 'lead', key: 'CASE-42' }], phase: { from: ['investigating'], to: ['fixing'] } })
  put(NOW - 2 * HOUR, 'alpha', { key: 'alpha', turn: true, for: [{ session: 'lead', key: 'CASE-42' }], holder: { from: 'me', to: 'you' }, phase: { from: ['fixing'], to: ['fixed'] }, move: { from: 'Patch', to: 'Review PR #42' } })
  put(NOW - 1 * HOUR, 'alpha', { ...answeredChange('alpha'), for: [{ session: 'lead', key: 'CASE-42' }] })
  put(NOW - 30 * 60_000, 'beta', { key: 'CASE-99·2', holder: { from: 'me', to: { external: 'ops' } }, move: { to: 'Wait on ops' } })
  writeFileSync(join(progressLogDir(dir), `${dayOf(NOW)}.jsonl`), '{"torn', { flag: 'a' })
})

afterEach(() => {
  setSystemTime()
  rmSync(dir, { recursive: true, force: true })
})

function run(args: string[], json = false, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = []
  const err: string[] = []
  const realLog = console.log
  const realErr = console.error
  console.log = (s: string) => { out.push(s) }
  console.error = (s: string) => { err.push(s) }
  try {
    return { code: progressLogCommand(args, dir, json, env), out, err }
  } finally {
    console.log = realLog
    console.error = realErr
  }
}

describe('hydra progress-log', () => {
  test('reads oldest first across day files and skips torn lines', () => {
    expect(readProgressLog(dir, {})).toHaveLength(5)
  })

  test('--key finds both the parent item and builder turns carrying `for`, plus case prefixes', () => {
    const entries = readProgressLog(dir, { key: 'CASE-42' })
    expect(entries).toHaveLength(4)
    expect(entries.map(e => [e.session, Boolean(e.turn), Boolean(e.answered)])).toEqual([
      ['lead', false, false],
      ['alpha', true, false],
      ['alpha', true, false],
      ['alpha', true, true],
    ])
    expect(readProgressLog(dir, { key: 'CASE-99' })).toHaveLength(1)
  })

  test('--holder matches from and to, including answered "you" turns and external names', () => {
    expect(readProgressLog(dir, { key: 'CASE-42', holder: 'you' })).toHaveLength(2)
    expect(readProgressLog(dir, { holder: 'ops' })).toHaveLength(1)
  })

  test('--since accepts relative durations and ISO 8601 timestamps', () => {
    expect(run(['--since', '2h'], true).out).toHaveLength(3)
    expect(run(['--since', new Date(NOW - 90 * 60_000).toISOString()], true).out).toHaveLength(2)
  })

  test('--session and --limit narrow results while keeping oldest-first order', () => {
    const { code, out } = run(['--session', 'alpha', '--limit', '2'], true)
    expect(code).toBe(0)
    const parsed = out.map(l => JSON.parse(l))
    expect(parsed).toHaveLength(2)
    expect(parsed[0].phase).toEqual({ from: ['fixing'], to: ['fixed'] })
    expect(parsed[1].answered).toBe(true)
  })

  test('human table shows timestamp, session, subject with `for` and arrows', () => {
    const { code, out } = run(['--key', 'CASE-42', '--holder', 'you'])
    expect(code).toBe(0)
    expect(out).toHaveLength(2)
    expect(out[0]).toContain('(turn) [for lead:CASE-42]')
    expect(out[0]).toContain('holder: me → you')
    expect(out[1]).toContain('holder: you (answered)')
  })

  test('refuses restricted and write-confined sessions with exit 1 and no output', () => {
    const r1 = run([], false, { HYDRA_RESTRICTED: '1' })
    expect(r1.code).toBe(1)
    expect(r1.out).toEqual([])
    expect(r1.err[0]).toContain('restricted')

    const r2 = run(['--json'], true, { HYDRA_WRITE_CONFINED: '1' })
    expect(r2.code).toBe(1)
    expect(r2.out).toEqual([])
    expect(r2.err[0]).toContain('write-confined')
  })

  test('bad options and empty matches behave cleanly', () => {
    expect(run(['--key', 'NO-SUCH']).out).toEqual(['no progress changes'])
    expect(run(['--since', 'soon']).code).toBe(1)
    expect(run(['--limit', '0']).code).toBe(1)
    expect(run(['--bogus']).code).toBe(1)
    rmSync(progressLogDir(dir), { recursive: true })
    expect(run([]).out).toEqual(['no progress changes'])
  })
})
