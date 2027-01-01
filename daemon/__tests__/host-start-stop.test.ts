// A host starts and stops a session. Start runs through the tmux seam (the create's own timeout and created-since logic are pinned in
// tmux.test.ts; this file pins what the host adds). Stop runs on the real execFile path, a tmux shim on PATH: the seam cannot show a
// child killed at its bound.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { KILL_TIMEOUT_MS, LocalHost, localTimeouts } from '../../infra/host/local-host.js'
import { _setTmuxForTesting } from '../../infra/tmux.js'

const host = new LocalHost()
const timeout = () => { throw Object.assign(new Error('tmux ETIMEDOUT'), { code: 'ETIMEDOUT' }) }
const missing = () => { throw Object.assign(new Error('exit 1'), { status: 1 }) }

describe('start', () => {
  const fake = (answer: (args: string[]) => string | void) => {
    const calls: string[][] = []
    _setTmuxForTesting({ exec: ((_f: string, args: string[]) => { calls.push(args); return answer(args) ?? '' }) as any })
    return calls
  }
  afterEach(() => _setTmuxForTesting())

  test('creates a detached session named for it, running its command, and says it is alive', async () => {
    const calls = fake(() => '')
    expect(await host.start({ tmuxName: 's', command: 'sleep 60' })).toBe('alive')
    // The host supplies these arguments; spawn-env.test.ts pins the per-OS environment flags.
    expect(calls.find(c => c[0] === 'new-session')?.slice(-4)).toEqual(['-d', '-s', 's', 'sleep 60'])
  })

  test('a tmux that does not answer after the create is unreachable, not dead', async () => {
    fake(args => { if (args[0] === 'has-session') timeout() })
    expect(await host.start({ tmuxName: 's', command: 'sleep 60' })).toBe('unreachable')
  })

  test('a create that times out leaves no session: it is killed and the timeout thrown', async () => {
    const calls = fake(args => { if (args[0] === 'new-session') timeout(); if (args[0] === 'display-message') missing() })
    await expect(host.start({ tmuxName: 's', command: 'sleep 60' })).rejects.toThrow('ETIMEDOUT')
    expect(calls.at(-1)).toEqual(['kill-session', '-t', '=s:'])
  })
})

describe('stop', () => {
  let dir: string
  const savedPath = process.env.PATH
  // `hang` in the name never answers; `gone` has no session; `stuck` refuses the kill but is still listed.
  beforeEach(() => {
    _setTmuxForTesting()
    dir = mkdtempSync(join(tmpdir(), 'hydra-stop-'))
    writeFileSync(join(dir, 'tmux'), `#!/bin/sh
echo "$*" >> "$(dirname "$0")/calls"
case "$*" in
  *hang*) exec sleep 5 ;;
  kill-session*gone:) exit 1 ;;
  kill-session*stuck:) exit 1 ;;
  has-session*stuck:) exit 0 ;;
  has-session*) exit 1 ;;
esac
`)
    chmodSync(join(dir, 'tmux'), 0o755)
    process.env.PATH = `${dir}:${savedPath}`
  })
  afterEach(() => { process.env.PATH = savedPath; rmSync(dir, { recursive: true, force: true }) })

  test('a tmux that does not answer is "not responding" within the bound, not a hang and not "stopped"', async () => {
    localTimeouts.killMs = 150
    try {
      const start = Date.now()
      expect(await host.stop('hang')).toBe('unreachable')
      expect(Date.now() - start).toBeLessThan(1500)
    } finally { localTimeouts.killMs = KILL_TIMEOUT_MS }
  })

  test('the kill names the session exactly, so otter does not end otter-2', async () => {
    await host.stop('otter')
    expect(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')).toContain('kill-session -t =otter:')
  })

  test('a session that is not there is stopped; one the kill failed on and tmux still lists is still running', async () => {
    expect(await host.stop('live')).toBe('stopped')
    expect(await host.stop('gone')).toBe('stopped')
    expect(await host.stop('stuck')).toBe('still running')
  })
})
