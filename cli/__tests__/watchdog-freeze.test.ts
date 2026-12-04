import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { captureFreeze, FREEZE_ALERT_TRIES, FREEZE_RECORDS_KEPT, freezeAlertText, mainThreadTopFrames, noteBeating, noteFreeze, readBootStep, type Probes } from '../watchdog-freeze.js'
import { FROZEN_BACKOFF_AFTER, RESTART_BACKOFF_S, frozenInRow, noteRestart, restartDue } from '../watchdog-restarts.js'
import { beforeRestart, type TickDeps } from '../watchdog-tick.js'
import { markBootStep } from '../../infra/boot-step.js'

// The shape of a real report: `sample` of a bun process parked in readFileSync on a FIFO with no writer (4 Dec's signature).
const REPORT = `Call graph:
    844 Thread_158315   DispatchQueue_1: com.apple.main-thread  (serial)
    + 844 start  (in dyld) + 1903  [0x7ff812db641f]
    +   844 ???  (in bun)  load address 0x10fcf2000 + 0xe9df4b  [0x110b8ff4b]
    +     844 ???  (in bun)  load address 0x10fcf2000 + 0xda163f  [0x110a9363f]
    +       844 ???  (in <unknown binary>)  [0x115f13c9e]
    +         844 openat$NOCANCEL  (in libsystem_kernel.dylib) + 226  [0x7ff8130e1506]
    +           844 __openat_nocancel  (in libsystem_kernel.dylib) + 10  [0x7ff8130d5d52]
    844 Thread_158318: JIT Worklist Helper Thread
    + 844 thread_start  (in libsystem_pthread.dylib) + 15  [0x7ff81311ebd3]
`

const probes = (calls: string[] = []): Probes => ({
  sample: pid => { calls.push(`sample ${pid}`); return REPORT },
  lsof: pid => { calls.push(`lsof ${pid}`); return `COMMAND PID\nbun ${pid} cwd DIR /x` },
})

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'watchdog-freeze-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

describe('the record of a frozen daemon', () => {
  test("the main thread's innermost named frames, innermost last; bun's unnamed ones and other threads left out", () => {
    expect(mainThreadTopFrames(REPORT)).toEqual(['start (dyld)', 'openat$NOCANCEL (libsystem_kernel.dylib)', '__openat_nocancel (libsystem_kernel.dylib)'])
    expect(mainThreadTopFrames(REPORT, 2)).toEqual(['openat$NOCANCEL (libsystem_kernel.dylib)', '__openat_nocancel (libsystem_kernel.dylib)'])
    // A lighter sibling branch ends the heaviest path: its frames are not the stack.
    const branched = REPORT.replace('    +           844 __openat_nocancel', '    +           800 __openat_nocancel').replace('    844 Thread_158318', '    +         44 kevent  (in libsystem_kernel.dylib) + 10  [0x1]\n    844 Thread_158318')
    expect(mainThreadTopFrames(branched).at(-1)).toBe('__openat_nocancel (libsystem_kernel.dylib)')
    expect(mainThreadTopFrames('sample failed: no such process')).toEqual([])
  })

  test(`the record holds the sample and lsof, and only the newest ${FREEZE_RECORDS_KEPT} are kept`, () => {
    const calls: string[] = []
    const first = captureFreeze(dir, 4242, Date.UTC(2026, 11, 4, 4, 30), probes(calls))
    expect(calls).toEqual(['sample 4242', 'lsof 4242'])
    expect(first.frames.at(-1)).toBe('__openat_nocancel (libsystem_kernel.dylib)')
    expect(readFileSync(first.path!, 'utf8')).toContain('== sample\nCall graph:')
    expect(readFileSync(first.path!, 'utf8')).toContain('== lsof\nCOMMAND PID')
    for (let i = 1; i <= FREEZE_RECORDS_KEPT + 3; i++) captureFreeze(dir, 4242, Date.UTC(2026, 11, 4, 4, 30) + i * 120_000, probes())
    const kept = readdirSync(join(dir, 'freezes'))
    expect(kept).toHaveLength(FREEZE_RECORDS_KEPT)
    expect(kept).not.toContain(first.path!.split('/').at(-1))
  })

  test('the boot step the daemon recorded is read back with its age', () => {
    expect(readBootStep(dir, 0)).toBeUndefined()
    markBootStep(dir, 'loading hydra.toml', 1_000_000)
    expect(readBootStep(dir, 1_030_000)).toEqual({ step: 'loading hydra.toml', ageS: 30, pid: process.pid })
  })
})

describe('the operator hears of a freeze once per episode, and once when it ends', () => {
  const sent: string[] = []
  const logged: string[] = []
  const ok = async (t: string) => { sent.push(t); return undefined }
  beforeEach(() => { sent.length = 0; logged.length = 0 })

  test('many frozen ticks: one message; a fresh heartbeat: one more; then a new freeze is a new episode', async () => {
    for (let t = 0; t < 20; t++) await noteFreeze(dir, 1000 + t * 120, `frozen ${t}`, ok, l => logged.push(l))
    expect(sent).toEqual(['frozen 0'])
    await noteBeating(dir, 4000, s => `back after ${s}s`, ok, l => logged.push(l))
    await noteBeating(dir, 4120, s => `back after ${s}s`, ok, l => logged.push(l))
    expect(sent).toEqual(['frozen 0', 'back after 3000s'])
    await noteFreeze(dir, 9000, 'frozen again', ok, l => logged.push(l))
    expect(sent.at(-1)).toBe('frozen again')
  })

  test(`a send that fails is tried on later ticks, ${FREEZE_ALERT_TRIES} in all, then left to the log; no recovery message for an episode never told`, async () => {
    let tries = 0
    const down = async () => { tries++; return 'send: 503' }
    for (let t = 0; t < 10; t++) await noteFreeze(dir, 1000 + t, 'frozen', down, l => logged.push(l))
    expect(tries).toBe(FREEZE_ALERT_TRIES)
    expect(logged).toContain('could not tell the operator of the freeze: send: 503')
    await noteBeating(dir, 2000, () => 'back', ok, l => logged.push(l))
    expect(sent).toEqual([])
  })

  test('the message names the boot step, the frames and the record', () => {
    const text = freezeAlertText('discord', { why: 'Heartbeat stale (368s > 300s), restarting daemon', step: 'loading hydra.toml', frames: ['openat$NOCANCEL (libsystem_kernel.dylib)'], record: '/s/freezes/freeze-x.txt', restart: 'is restarting it' })
    expect(text).toContain('froze (Heartbeat stale (368s > 300s))')
    expect(text).toContain('Boot step: loading hydra.toml')
    expect(text).toContain('• openat$NOCANCEL (libsystem_kernel.dylib)')
    expect(text).toContain('/s/freezes/freeze-x.txt')
  })
})

describe('restarts into the same freeze back off', () => {
  test(`after ${FROZEN_BACKOFF_AFTER} restarts in a row whose daemon never beat, the next waits ${RESTART_BACKOFF_S[0]}s, then longer, up to ${RESTART_BACKOFF_S.at(-1)}s; a beat starts the count over`, () => {
    const beat = 1000   // the frozen daemon's last heartbeat: no restart after it ever beats
    let now = 1400
    for (let i = 0; i < FROZEN_BACKOFF_AFTER; i++) {
      expect(restartDue(dir, now, beat)).toEqual({ due: true })
      noteRestart(dir, now, 'Heartbeat stale', '/log', beat)
      now += 120
    }
    expect(frozenInRow(dir, beat)).toBe(FROZEN_BACKOFF_AFTER)
    expect(restartDue(dir, now, beat)).toEqual({ due: false, waitS: RESTART_BACKOFF_S[0] - 120 })
    now += RESTART_BACKOFF_S[0] - 120
    expect(restartDue(dir, now, beat)).toEqual({ due: true })
    noteRestart(dir, now, 'Heartbeat stale', '/log', beat)
    expect(restartDue(dir, now + RESTART_BACKOFF_S[0], beat).due).toBe(false)
    expect(restartDue(dir, now + RESTART_BACKOFF_S[1], beat).due).toBe(true)
    for (let i = 0; i < 5; i++) { now += 3600; noteRestart(dir, now, 'Heartbeat stale', '/log', beat) }
    expect(restartDue(dir, now + RESTART_BACKOFF_S.at(-1)! - 1, beat).due).toBe(false)
    // The last restart's daemon beat: the count is 0, and a restart is due at once.
    expect(frozenInRow(dir, now + 30)).toBe(0)
    expect(restartDue(dir, now + 60, now + 30)).toEqual({ due: true })
  })
})

describe('beforeRestart: the record, the message and the decision', () => {
  const TOKEN = 'MTIzNDU2Nzg5MDEyMzQ1Njc4OQ.fake.token-value'
  const run = () => {
    const sent: string[] = [], logged: string[] = [], calls: string[] = []
    const d: TickDeps = { stateDir: dir, platform: 'discord', log: l => logged.push(l), send: async t => { sent.push(t); return undefined }, probes: probes(calls) }
    return { d, sent, logged, calls }
  }
  beforeEach(() => {
    writeFileSync(join(dir, 'daemon.pid'), '4242\n')
    writeFileSync(join(dir, '.env'), `DISCORD_BOT_TOKEN=${TOKEN}\n`)
    markBootStep(dir, 'loading hydra.toml', 1_000_000)
  })

  test('a frozen daemon: its record is taken, the operator is told the step and frames, and it is restarted; never the token', async () => {
    const { d, sent, logged, calls } = run()
    expect(await beforeRestart(d, { kind: 'frozen', line: 'Heartbeat stale (368s > 300s), restarting daemon' }, 632, 1000)).toBe(true)
    expect(calls).toEqual(['sample 4242', 'lsof 4242'])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('Boot step: loading hydra.toml')
    expect(sent[0]).toContain('openat$NOCANCEL')
    expect(logged.join('\n')).toContain('frozen daemon (pid 4242) at boot step "loading hydra.toml"')
    const record = readdirSync(join(dir, 'freezes')).map(f => readFileSync(join(dir, 'freezes', f), 'utf8')).join('')
    for (const out of [sent.join(''), logged.join(''), record]) expect(out).not.toContain(TOKEN)
  })

  test('a spinning daemon: its record is taken, nobody is messaged; a missing one: neither', async () => {
    const spin = run()
    expect(await beforeRestart(spin.d, { kind: 'spinning', line: 'Daemon CPU pinned' }, 990, 1000)).toBe(true)
    expect(spin.calls).toEqual(['sample 4242', 'lsof 4242'])
    expect(spin.sent).toEqual([])
    const gone = run()
    expect(await beforeRestart(gone.d, { kind: 'missing', line: 'Daemon tmux session missing, starting' }, 990, 1000)).toBe(true)
    expect(gone.calls).toEqual([])
    expect(existsSync(join(dir, 'freeze-episode.json'))).toBe(false)
  })

  test('while backing off: no restart, no record, no message', async () => {
    for (let i = 0; i < FROZEN_BACKOFF_AFTER; i++) noteRestart(dir, 1000 + i * 120, 'Heartbeat stale', '/log', 600)
    const { d, sent, calls, logged } = run()
    expect(await beforeRestart(d, { kind: 'frozen', line: 'Heartbeat stale' }, 600, 1000 + FROZEN_BACKOFF_AFTER * 120)).toBe(false)
    expect(calls).toEqual([])
    expect(sent).toEqual([])
    expect(logged.at(-1)).toStartWith(`not restarting: ${FROZEN_BACKOFF_AFTER} restarts in a row froze`)
  })
})
