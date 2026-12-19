// SshHost carries a Host call to another machine and says plainly when that machine did not answer. There is no second machine here: the far side is
// `hydra host <op>` as a child process over a real LocalHost (host-remote.ts), so the marshalling is real and ssh is not. Real ssh behaviour is unverified.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { INBOX_LIMITS } from '../../config/write-confinement.js'
import { HostProtocolError, HostUnreachableError, SNAPSHOT_FRESH_MS, SSH_CHANNELS, SSH_RESERVED, SshHost, TRANSPORT_MARGIN_MS, UNREACHABLE_HOLD_MS, type SshRun } from '../../infra/host/ssh-host.js'
import { INTERACT_TIMEOUT_MS, KILL_TIMEOUT_MS, SCREEN_TIMEOUT_MS } from '../../infra/host/local-host.js'
import { NEW_SESSION_TIMEOUT_MS } from '../../infra/tmux-session.js'
import { TMUX_TIMEOUT_MS } from '../../infra/tmux.js'
import { WATCH_ERRORS } from '../../infra/detect-pr.js'
import { WIRE_SENTINEL, encodeResponse, type WireOp, type WireValue } from '../../shared/host-wire.js'
import { localRemote } from './host-remote.js'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'host-ssh-')))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const answer = <K extends WireOp>(op: K, value: WireValue[K]) => ({ code: 0, signal: null, stdout: `${encodeResponse(op, value)}\n` })
const snapshotOf = (names: string[] | undefined): WireValue['snapshot'] => ({ procs: [], roots: names?.map((n, i) => [n, i + 1] as [string, number]), pressure: { load1: 0, cores: 1 } })

describe('every op end to end through the far side', () => {
  const state = join(root, 'far-state'), work = join(root, 'work')
  const calls: string[][] = []
  let host: SshHost
  beforeAll(() => { mkdirSync(state); mkdirSync(work); host = new SshHost({ name: 'mini', target: 'unused', run: localRemote(state, calls) }) })

  test('start, liveness, interact, screen, snapshot, stop', async () => {
    expect(await host.start({ tmuxName: 'sshspec', command: 'cat # SECRET-TOKEN-123' })).toBe('alive')
    expect(host.view().liveness('sshspec')).toBe('alive')
    expect(host.view().liveness('sshspec-other')).toBe('dead')
    await host.interact({ tmuxName: 'sshspec' }, { kind: 'literal', text: 'hello far side' })
    await host.interact({ tmuxName: 'sshspec' }, { kind: 'keys', keys: ['C-l'] })
    await host.interact({ tmuxName: 'sshspec' }, { kind: 'paste', text: 'pasted text' })
    await Bun.sleep(300)
    expect(await host.screen({ tmuxName: 'sshspec' }, { lines: 20 })).toContain('pasted text')
    expect((await host.snapshot()).roots?.has('sshspec')).toBe(true)
    expect(await host.stop('sshspec')).toBe('stopped')
    expect(host.view().liveness('sshspec')).toBe('dead')
  }, 60_000)

  test('worktree, put, pull and task answer as the local host does, bytes included', async () => {
    expect(await host.worktree({ kind: 'adopt', path: join(root, 'no-such-folder') })).toMatchObject({ ok: false })
    expect(await host.put({ kind: 'text_file', text: 'short', from: 'a', to: 'b' })).toEqual({ ok: true, text: 'short' })
    const bytes = new Uint8Array(256).map((_, i) => i)
    const put = await host.put({ kind: 'inbox_batch', target: { mode: 'confined', workdir: work, limits: INBOX_LIMITS }, files: [{ name: 'b.bin', data: bytes }] })
    if (!put.ok) throw new Error(put.reason)
    expect(new Uint8Array(readFileSync(put.paths[0]!))).toEqual(bytes)
    const pulled = await host.pull({ kind: 'confined', policy: { workdir: work, denyCommands: [], cannotRead: [], servers: [] }, files: [put.paths[0]], maxFiles: 1 })
    if (!pulled.ok) throw new Error(pulled.reason)
    expect(pulled.files[0]!.data).toEqual(bytes)
    expect(await host.runTask({ kind: 'detect_pr', cwd: work })).toEqual({ ok: false, reason: WATCH_ERRORS.NO_PR })
  }, 60_000)

  // Regression: the far `hydra` exited before its stdout pipe drained, so an answer past the pipe's buffer (131072 bytes) arrived cut and read as a protocol error.
  test('an answer over 1 MB arrives intact', async () => {
    const big = new Uint8Array(2_000_000).map((_, i) => i % 251)
    const path = join(work, 'big.bin')
    writeFileSync(path, big)
    const pulled = await host.pull({ kind: 'confined', policy: { workdir: work, denyCommands: [], cannotRead: [], servers: [] }, files: [path], maxFiles: 1 })
    if (!pulled.ok) throw new Error(pulled.reason)
    expect(pulled.files[0]!.data).toEqual(big)
  }, 60_000)

  // Regression: a launch command carries tokens, so it travels on stdin; argv is what `ps` shows on both machines.
  test('every call is `hydra host <op>`: nothing of a request is in argv', () => {
    expect(calls.length).toBeGreaterThan(8)
    for (const argv of calls) {
      expect(argv.slice(0, 2)).toEqual(['hydra', 'host'])
      expect(argv).toHaveLength(3)
      expect(argv.join(' ')).not.toContain('SECRET')
    }
  })
})

describe('what the far side does not say', () => {
  const never = (run: SshRun) => new SshHost({ name: 'mini', target: 'unused', run, now: () => 0 })
  const exits = (code: number | null, stdout = '') => () => Promise.resolve({ code, signal: code === null ? 'SIGKILL' : null, stdout })

  // Regression: an unreachable host must read as unreachable, never as a dead session or an empty pane, and a malformed answer must not read as either.
  for (const [what, code] of [['ssh itself failed (255)', 255], ['hydra cannot run (126)', 126], ['hydra not found (127)', 127], ['the call was killed at its timeout', null]] as const) {
    test(`${what} is unreachable: start and stop say so, the rest reject with HostUnreachableError`, async () => {
      const host = never(exits(code))
      expect(await host.start({ tmuxName: 's', command: 'x' })).toBe('unreachable')
      expect(await never(exits(code)).stop('s')).toBe('unreachable')
      await expect(never(exits(code)).screen({ tmuxName: 's' })).rejects.toBeInstanceOf(HostUnreachableError)
      await expect(never(exits(code)).snapshot()).rejects.toThrow('host mini is not answering')
    })
  }

  const wrong: [string, SshRun][] = [
    ['another exit', exits(1)],
    ['exit 0 without an answer line', exits(0, 'banner only\n')],
    ['an answer that is not JSON', exits(0, `${WIRE_SENTINEL}{nope\n`)],
    ['another version', exits(0, `${WIRE_SENTINEL}{"v":2,"ok":true,"value":"x"}\n`)],
  ]
  for (const [what, run] of wrong) {
    test(`${what} is a protocol error, not unreachable and not an answer`, async () => {
      await expect(never(run).screen({ tmuxName: 's' })).rejects.toBeInstanceOf(HostProtocolError)
      await expect(never(run).start({ tmuxName: 's', command: 'x' })).rejects.toBeInstanceOf(HostProtocolError)
      await expect(never(run).stop('s')).rejects.toBeInstanceOf(HostProtocolError)
    })
  }
})

describe('view reads the last good snapshot and never says dead without one', () => {
  const clock = { t: 1_000 }
  const withSnapshot = (names: string[] | undefined) => {
    let next: ReturnType<SshRun> = Promise.resolve(answer('snapshot', snapshotOf(names)))
    const host = new SshHost({ name: 'mini', target: 'unused', run: () => next, now: () => clock.t })
    return { host, then: (r: Awaited<ReturnType<SshRun>>) => { next = Promise.resolve(r) } }
  }

  // Regression: before any snapshot, or after a failed one, a session on that host must not be marked dead (that cannot be taken back).
  test('no snapshot yet: unreachable for every name', () => {
    expect(withSnapshot(['a']).host.view().liveness('a')).toBe('unreachable')
  })

  test('a good snapshot gives alive for a listed session and dead for an unlisted one', async () => {
    const { host } = withSnapshot(['a'])
    await host.snapshot()
    expect([host.view().liveness('a'), host.view().liveness('b')]).toEqual(['alive', 'dead'])
  })

  test('a failed snapshot (unreachable or protocol error) and an old one read unreachable for every name', async () => {
    for (const bad of [{ code: 255, signal: null, stdout: '' }, { code: 1, signal: null, stdout: '' }]) {
      const { host, then } = withSnapshot(['a'])
      await host.snapshot()
      then(bad)
      clock.t += UNREACHABLE_HOLD_MS + 1
      await host.snapshot().catch(() => {})
      expect([host.view().liveness('a'), host.view().liveness('b')]).toEqual(['unreachable', 'unreachable'])
    }
    const { host } = withSnapshot(['a'])
    await host.snapshot()
    clock.t += SNAPSHOT_FRESH_MS + 1
    expect(host.view().liveness('a')).toBe('unreachable')
  })

  // Regression: marking a session dead is irreversible, so a reading taken before a stop must not outlive it: not while the next one is awaited, not when it arrives late.
  test('after a stop, no reading from before it is believed', async () => {
    const waiting: ((r: Awaited<ReturnType<SshRun>>) => void)[] = []
    let calls = 0
    const run: SshRun = argv => {
      calls++
      if (calls === 1) return Promise.resolve(answer('snapshot', snapshotOf(['a'])))
      if (argv[2] === 'stop') { clock.t += 1_000; return Promise.resolve(answer('stop', 'stopped')) }
      return new Promise(resolve => waiting.push(resolve))
    }
    const host = new SshHost({ name: 'mini', target: 'unused', run, now: () => clock.t })
    await host.snapshot()
    expect(host.view().liveness('a')).toBe('alive')
    const late = host.snapshot()
    const stopped = host.stop('a')
    await Bun.sleep(20)
    expect(host.view().liveness('a')).toBe('unreachable')
    waiting[1]!(answer('snapshot', snapshotOf([])))
    expect(await stopped).toBe('stopped')
    waiting[0]!(answer('snapshot', snapshotOf(['a'])))
    await late
    expect(host.view().liveness('a')).toBe('dead')
  })

  // Regression: a start that timed out may still have run there; the old snapshot (without the new session) must not make it read dead.
  test('a start that did not answer after a good snapshot reads unreachable, not dead (timeout and exit 1)', async () => {
    for (const code of [null, 1]) {
      const { host, then } = withSnapshot(['old'])
      await host.snapshot()
      then({ code, signal: code === null ? 'SIGKILL' : null, stdout: '' })
      await host.start({ tmuxName: 'new', command: 'x' }).catch(() => {})
      expect(host.view().liveness('new')).toBe('unreachable')
      expect(host.view().liveness('old')).toBe('unreachable')
    }
  })

  test('a snapshot whose tmux read failed there says nothing about any session', async () => {
    const { host } = withSnapshot(undefined)
    await host.snapshot()
    expect(host.view().liveness('a')).toBe('unreachable')
  })
})

describe('the hold, the channels and the pane order', () => {
  // Regression: a down link costs one timeout; every call after it, within the hold, fails at once without a new ssh.
  test('after an unreachable answer calls fail without running ssh until the hold ends', async () => {
    let ran = 0, t = 0
    const host = new SshHost({ name: 'mini', target: 'unused', now: () => t, run: () => { ran++; return Promise.resolve({ code: 255, signal: null, stdout: '' }) } })
    await expect(host.screen({ tmuxName: 's' })).rejects.toBeInstanceOf(HostUnreachableError)
    await expect(host.screen({ tmuxName: 's' })).rejects.toBeInstanceOf(HostUnreachableError)
    expect(await host.stop('s')).toBe('unreachable')
    expect(ran).toBe(1)
    t = UNREACHABLE_HOLD_MS
    await expect(host.screen({ tmuxName: 's' })).rejects.toBeInstanceOf(HostUnreachableError)
    expect(ran).toBe(2)
  })

  // Regression: a call during the hold must fail at once, not queue behind busy channels for a turn it will not get.
  test('with every channel busy, a call during the hold rejects without waiting', async () => {
    let t = 0
    const gates: (() => void)[] = []
    const run: SshRun = (argv) => {
      if (argv[2] === 'stop') return Promise.resolve({ code: 255, signal: null, stdout: '' })
      return new Promise(resolve => gates.push(() => resolve(answer('screen', 'x'))))
    }
    const host = new SshHost({ name: 'mini', target: 'unused', now: () => t, run })
    const busy = Array.from({ length: SSH_CHANNELS - SSH_RESERVED }, () => host.screen({ tmuxName: 's' }))
    await host.stop('s')
    const snapshots = Array.from({ length: SSH_RESERVED }, () => host.snapshot().catch(e => e))
    const during = await Promise.race([host.screen({ tmuxName: 's' }).catch(e => e), Bun.sleep(100).then(() => 'still waiting')])
    expect(during).toBeInstanceOf(HostUnreachableError)
    for (const g of gates) g()
    await Promise.all([...busy, ...snapshots])
  })

  // Regression: slow tasks must not starve a health check: only snapshot and stop may use the last SSH_RESERVED channels.
  test('ordinary calls stop at the channels not reserved; a snapshot and a stop still run', async () => {
    const started: WireOp[] = [], gates: (() => void)[] = []
    const run: SshRun = (argv) => new Promise(resolve => {
      const op = argv[2] as WireOp
      started.push(op)
      gates.push(() => resolve(op === 'snapshot' ? answer('snapshot', snapshotOf([])) : op === 'stop' ? answer('stop', 'stopped') : answer('screen', 'x')))
    })
    const host = new SshHost({ name: 'mini', target: 'unused', run })
    const screens = Array.from({ length: SSH_CHANNELS + 2 }, () => host.screen({ tmuxName: 's' }))
    await Bun.sleep(20)
    expect(started).toHaveLength(SSH_CHANNELS - SSH_RESERVED)
    const health = [host.snapshot(), host.stop('s')]
    await Bun.sleep(20)
    expect(started.slice(SSH_CHANNELS - SSH_RESERVED)).toEqual(['snapshot', 'stop'])
    expect(started).toHaveLength(SSH_CHANNELS)
    while (gates.length) { gates.shift()!(); await Bun.sleep(5) }
    await Promise.all([...screens, ...health])
    expect(started.filter(o => o === 'screen')).toHaveLength(SSH_CHANNELS + 2)
  })

  // Regression: two writes to one pane over two ssh calls must not interleave (a text, another text, then both Enters), and an interrupt must not land between a text and its Enter.
  test('writes to one pane run one at a time, an interrupt waits for a typed message, another pane is not held', async () => {
    const started: string[] = [], gates = new Map<string, () => void>()
    const run: SshRun = (_argv, stdin) => new Promise(resolve => {
      const { target, action } = JSON.parse(stdin).args as { target: { tmuxName: string }; action: { kind: string; text?: string } }
      const id = `${target.tmuxName}:${action.text ?? action.kind}`
      started.push(id)
      gates.set(id, () => resolve({ code: 0, signal: null, stdout: `${encodeResponse('interact', null)}\n` }))
    })
    const host = new SshHost({ name: 'mini', target: 'unused', run })
    const a = host.interact({ tmuxName: 'p' }, { kind: 'literal', text: 'A' })
    const b = host.interact({ tmuxName: 'p' }, { kind: 'literal', text: 'B' })
    await Bun.sleep(10)
    const esc = host.interact({ tmuxName: 'p' }, { kind: 'interrupt' })
    const other = host.interact({ tmuxName: 'q' }, { kind: 'literal', text: 'C' })
    await Bun.sleep(20)
    expect(started).toEqual(['p:A', 'q:C'])
    gates.get('p:A')!(); await a
    await Bun.sleep(20)
    expect(started.slice(2).sort()).toEqual(['p:B', 'p:interrupt'])
    gates.get('p:B')!(); gates.get('p:interrupt')!(); gates.get('q:C')!()
    await Promise.all([b, esc, other])
  })
})

describe('timeouts and stderr', () => {
  // Regression: the ssh call must outlive the far side's own limit, so the far side times out first and says so; a paste is three tmux calls, a literal two, keys one.
  test('each timeout is the far side bound plus the transport margin where the far side has one', async () => {
    const seen: [string, number][] = []
    const run: SshRun = (argv, _stdin, timeoutMs) => {
      seen.push([argv[2]!, timeoutMs])
      const op = argv[2] as WireOp
      return Promise.resolve(op === 'task' ? { code: 0, signal: null, stdout: `${encodeResponse('task', { ok: true, text: 'x' })}\n` } : answer('interact' as WireOp, null as never))
    }
    const host = new SshHost({ name: 'mini', target: 'unused', run })
    await host.runTask({ kind: 'ask_fork', claudeSessionId: 'c', cwd: '/', question: 'q', timeoutMs: 7_000 })
    await host.interact({ tmuxName: 'a' }, { kind: 'paste', text: 'p' })
    await host.interact({ tmuxName: 'a' }, { kind: 'literal', text: 'l' })
    await host.interact({ tmuxName: 'a' }, { kind: 'keys', keys: ['C-l'] })
    await host.screen({ tmuxName: 'a' }).catch(() => {})
    const tmux = INTERACT_TIMEOUT_MS
    expect(seen).toEqual([['task', 7_000 + TRANSPORT_MARGIN_MS], ['interact', 3 * tmux + TRANSPORT_MARGIN_MS], ['interact', 2 * tmux + TRANSPORT_MARGIN_MS], ['interact', tmux + TRANSPORT_MARGIN_MS], ['screen', SCREEN_TIMEOUT_MS + TRANSPORT_MARGIN_MS]])
    seen.length = 0
    await host.start({ tmuxName: 's', command: 'x' }).catch(() => {})
    await host.stop('s').catch(() => {})
    expect(seen.map(([op, ms]) => [op, ms])).toEqual([['start', NEW_SESSION_TIMEOUT_MS + 3 * TMUX_TIMEOUT_MS + TRANSPORT_MARGIN_MS], ['stop', KILL_TIMEOUT_MS + TMUX_TIMEOUT_MS + TRANSPORT_MARGIN_MS]])
  })

  // Regression: "exit 1" alone leaves nobody knowing why; the far side's last words go into the reason, behind the host's name.
  test('the far side stderr tail is in the protocol error and the unreachable reason', async () => {
    const long = `${'x'.repeat(2_000)}Permission denied (publickey)`
    const exit = (code: number) => new SshHost({ name: 'mini', target: 'unused', run: () => Promise.resolve({ code, signal: null, stdout: '', stderr: long }) })
    const proto = await exit(1).screen({ tmuxName: 's' }).catch(e => e)
    expect(proto).toBeInstanceOf(HostProtocolError)
    expect(proto.message.startsWith('host mini: screen: exit 1: ')).toBe(true)
    expect(proto.message.endsWith('Permission denied (publickey)')).toBe(true)
    expect(proto.message.length).toBeLessThan(600)
    const down = await exit(255).screen({ tmuxName: 's' }).catch(e => e)
    expect(down.message).toBe(`host mini is not answering: ${long.slice(-500)}`)
    expect((await new SshHost({ name: 'mini', target: 'unused', run: () => Promise.resolve({ code: 255, signal: null, stdout: '' }) }).screen({ tmuxName: 's' }).catch(e => e)).message).toBe('host mini is not answering')
  })
})
