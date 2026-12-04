import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { reachable, tickVerdict, type DaemonProbe } from '../watchdog-tick.js'
import { checkDaemonCpu } from '../watchdog-cpu.js'

const STALE = 300

// A healthy daemon: tmux up, fresh heartbeat, network up, not spinning.
function probe(over: Partial<DaemonProbe> = {}, calls: string[] = []): DaemonProbe {
  const track = <T>(name: string, v: () => T) => () => { calls.push(name); return v() }
  return {
    tmuxExists: track('tmux', () => true),
    heartbeatAgeS: track('heartbeat', () => 10),
    tmuxAgeS: track('tmuxAge', () => 1_000),
    networkUp: track('network', () => true),
    cpu: track('cpu', () => null),
    ...over,
  }
}

describe('tickVerdict', () => {
  test('a healthy daemon is beating, and the network is never probed', () => {
    const calls: string[] = []
    expect(tickVerdict(probe({}, calls), STALE)).toEqual({ kind: 'beating' })
    expect(calls).not.toContain('network')
    expect(calls).toContain('cpu')
  })

  test('a spinning daemon is restarted, with the CPU log line', () => {
    expect(tickVerdict(probe({ cpu: () => ({ pct: 98, samples: 2 }) }), STALE))
      .toEqual({ kind: 'spinning', cause: 'Daemon CPU pinned (98% >= 90% for 2 ticks)' })
  })

  test('a spinning daemon is left alone while the network is down: its heartbeat is fresh, so it is beating', () => {
    expect(tickVerdict(probe({ cpu: () => ({ pct: 98, samples: 2 }), networkUp: () => false }), STALE)).toEqual({ kind: 'beating' })
  })

  test('a restart for a missing tmux session or a stale heartbeat comes first, and the CPU is not sampled', () => {
    const missing: string[] = []
    expect(tickVerdict(probe({ tmuxExists: () => false }, missing), STALE)).toEqual({ kind: 'missing', cause: 'Daemon tmux session missing' })
    expect(missing).not.toContain('cpu')
    const stale: string[] = []
    expect(tickVerdict(probe({ heartbeatAgeS: () => 364 }, stale), STALE)).toEqual({ kind: 'frozen', cause: 'Heartbeat stale (364s > 300s)' })
    expect(stale).not.toContain('cpu')
  })

  test('a stale heartbeat while the network is down is held (runTick bounds the hold), and the CPU check still samples', () => {
    const calls: string[] = []
    expect(tickVerdict(probe({ heartbeatAgeS: () => 364, networkUp: () => { calls.push('network'); return false } }, calls), STALE))
      .toEqual({ kind: 'held', restart: { kind: 'frozen', cause: 'Heartbeat stale (364s > 300s)' } })
    expect(calls).toContain('cpu')
    expect(calls.filter(c => c === 'network')).toHaveLength(1)   // one curl a tick, however many checks ask
  })

  test('no heartbeat file: restart once the daemon has run past the stale threshold', () => {
    expect(tickVerdict(probe({ heartbeatAgeS: () => null, tmuxAgeS: () => 400 }), STALE)).toEqual({ kind: 'frozen', cause: 'No heartbeat after 400s' })
    expect(tickVerdict(probe({ heartbeatAgeS: () => null, tmuxAgeS: () => 60 }), STALE)).toBeNull()
    // A heartbeat older than the daemon's session is the last daemon's: this one, 120 s old, is still booting.
    expect(tickVerdict(probe({ heartbeatAgeS: () => 420, tmuxAgeS: () => 120 }), STALE)).toBeNull()
    expect(tickVerdict(probe({ heartbeatAgeS: () => 420, tmuxAgeS: () => 400 }), STALE)).toEqual({ kind: 'frozen', cause: 'No heartbeat after 400s' })
    expect(tickVerdict(probe({ heartbeatAgeS: () => 420, tmuxAgeS: () => 1_000 }), STALE)).toEqual({ kind: 'frozen', cause: 'Heartbeat stale (420s > 300s)' })
  })

  test('no heartbeat of its own while the network is down: held, as a stale one is', () => {
    const held = { kind: 'held', restart: { kind: 'frozen', cause: 'No heartbeat after 400s' } } as const
    expect(tickVerdict(probe({ heartbeatAgeS: () => 700, tmuxAgeS: () => 400, networkUp: () => false }), STALE)).toEqual(held)
    expect(tickVerdict(probe({ heartbeatAgeS: () => null, tmuxAgeS: () => 400, networkUp: () => false }), STALE)).toEqual(held)
  })

  test('the network check counts only a connection that never reached a server as down: an HTTP error status is an answer', async () => {
    // A server that answers every request with the status in its path, in its own process (the check blocks this one).
    const server = Bun.spawn(['bun', '-e', "const s = Bun.serve({ port: 0, fetch: r => new Response('', { status: Number(new URL(r.url).pathname.slice(1)) }) }); console.log(s.port)"], { stdout: 'pipe' })
    try {
      const { value } = await server.stdout.getReader().read()
      const port = Number(new TextDecoder().decode(value).trim())
      for (const status of [200, 429, 503]) expect(reachable(`http://127.0.0.1:${port}/${status}`)).toBe(true)
    } finally { server.kill('SIGKILL') }
    // Port 9 on loopback: nothing listens, so the connection is refused (curl exit 7).
    expect(reachable('http://127.0.0.1:9/', 2)).toBe(false)
    // A check that fails for its own reasons (here curl refuses the scheme, exit 1) is not evidence of an outage.
    expect(reachable('nope://127.0.0.1/', 2)).toBe(true)
  })
})

// The tick end to end over the real CPU check: the test process plays the daemon, and each
// "hot" tick rewinds the stored CPU reading so the interval reads as pinned.
describe('watchdog ticks over a spinning daemon', () => {
  let dir: string
  let network = true
  const sample = () => join(dir, 'watchdog-cpu.json')
  const tick = (at: number, hot: boolean) => {
    try {
      const s = JSON.parse(readFileSync(sample(), 'utf8'))
      writeFileSync(sample(), JSON.stringify({ ...s, cpuSeconds: hot ? -1_000_000 : 1e12, at: at - 120 }))
    } catch {}
    const v = tickVerdict(probe({ networkUp: () => network, cpu: () => checkDaemonCpu(dir, at, () => {}) }), STALE)
    return v && 'cause' in v ? v.cause : null
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'watchdog-tick-'))
    writeFileSync(join(dir, 'daemon.pid'), `${process.pid}\n`)
    network = true
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  test('baseline, then the second hot tick in a row restarts', () => {
    expect(tick(1_000, false)).toBeNull()
    expect(tick(2_000, true)).toBeNull()
    expect(tick(3_000, true)).toStartWith('Daemon CPU pinned')
  })

  test('a cool tick between hot ones starts the count over', () => {
    tick(1_000, false)
    tick(2_000, true)
    expect(tick(3_000, false)).toBeNull()
    expect(tick(4_000, true)).toBeNull()
    expect(tick(5_000, true)).toStartWith('Daemon CPU pinned')
  })

  test('pinned while the network is down: no restart, the count keeps going, and the first tick back online restarts', () => {
    tick(1_000, false)
    network = false
    expect(tick(2_000, true)).toBeNull()
    expect(tick(3_000, true)).toBeNull()
    network = true
    const back = tick(4_000, true)
    expect(back).toStartWith('Daemon CPU pinned')
    expect(back).toContain('for 3 ticks')
  })
})
