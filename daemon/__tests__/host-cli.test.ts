// `hydra host <op>` refuses what it cannot run before anything runs, and answers with one sentinel line otherwise. The ops themselves are pinned
// end to end in host-ssh.test.ts (every op through SshHost, real LocalHost on the far side).
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { WIRE_SENTINEL, WIRE_VERSION } from '../../shared/host-wire.js'
import { runHostCli } from './host-remote.js'

const state = mkdtempSync(join(tmpdir(), 'host-cli-'))
afterAll(() => rmSync(state, { recursive: true, force: true }))
const req = (over: object) => JSON.stringify({ v: WIRE_VERSION, op: 'stop', args: { tmuxName: 'never-started-xyz' }, ...over })

describe('hydra host refuses before anything runs: exit 2, one stderr line, no sentinel', () => {
  // Regression: a refused request must never reach a host call; the table is closed and the envelope is checked first.
  const refused: [string, string[], string][] = [
    ['an op outside the set', ['rm'], req({ op: 'rm' })],
    ['a second argument', ['stop', 'x'], req({})],
    ['a request for another op than the one named', ['screen'], req({})],
    ['a wrong version', ['stop'], req({ v: 2 })],
    ['a body that is not JSON', ['stop'], 'not json'],
    ['an op name every object has', ['toString'], req({ op: 'toString' })],
    ['__proto__ as the op', ['__proto__'], req({ op: '__proto__' })],
    ['a start without a tmux name', ['start'], req({ op: 'start', args: { command: 'sleep 100' } })],
    ['a start with no fields', ['start'], req({ op: 'start', args: {} })],
    ['an interact kind outside the set', ['interact'], req({ op: 'interact', args: { target: { tmuxName: 'x' }, action: { kind: 'rm' } } })],
    ['an interact without a tmux name', ['interact'], req({ op: 'interact', args: { target: {}, action: { kind: 'interrupt' } } })],
    ['a request without args', ['stop'], JSON.stringify({ v: WIRE_VERSION, op: 'stop' })],
  ]
  for (const [name, args, stdin] of refused) {
    test(name, async () => {
      const r = await runHostCli(args, stdin, state)
      expect(r.code).toBe(2)
      expect(r.stdout).not.toContain(WIRE_SENTINEL)
      expect(r.stderr.trim().split('\n')).toHaveLength(1)
    }, 20_000)
  }
})

test('a request it can run is answered with one sentinel line and exit 0', async () => {
  const r = await runHostCli(['stop'], req({}), state)
  expect(r.code).toBe(0)
  expect(r.stdout.trim()).toBe(`${WIRE_SENTINEL}${JSON.stringify({ v: WIRE_VERSION, ok: true, value: 'stopped' })}`)
}, 20_000)

// Regression: a failed start's error names the tmux argv, which holds the launch command (tokens), and the far side's stderr crosses the link.
test('a failed start does not print the launch command on stderr', async () => {
  const start = JSON.stringify({ v: WIRE_VERSION, op: 'start', args: { tmuxName: 'clidupe', command: 'cat # SECRET-TOKEN-456' } })
  try {
    expect((await runHostCli(['start'], start, state)).code).toBe(0)
    const again = await runHostCli(['start'], start, state)
    expect(again.code).toBe(1)
    expect(again.stderr).toContain('clidupe')
    expect(again.stderr).not.toContain('SECRET-TOKEN-456')
  } finally {
    await runHostCli(['stop'], req({ args: { tmuxName: 'clidupe' } }), state)
  }
}, 30_000)
