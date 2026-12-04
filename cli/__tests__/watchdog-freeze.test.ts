import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { captureFreeze, FREEZE_ALERT_TRIES, FREEZE_RECORDS_KEPT, freezeAlertText, mainThreadTopFrames, noteBeating, noteFreeze, readBootStep, type Probes } from '../watchdog-freeze.js'
import { FROZEN_BACKOFF_AFTER, RESTART_BACKOFF_S, frozenInRow, noteRestart, restartDue } from '../watchdog-restarts.js'
import { BOOT_STEP_FILE, WATCHDOG_ALERT_FILE } from '../../shared/constants.js'
import { beforeRestart, byteRevivalAllowed, daemonInPane, NETWORK_HOLD_MAX_S, reasonLine, runTick, tickVerdict, type RestartReason, type TickDeps } from '../watchdog-tick.js'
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
    const text = freezeAlertText('discord', { why: 'Heartbeat stale (368s > 300s)', step: 'loading hydra.toml', frames: ['openat$NOCANCEL (libsystem_kernel.dylib)'], record: '/s/freezes/freeze-x.txt', restart: 'is restarting it' })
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
      expect(restartDue(dir, now, beat)).toMatchObject({ due: true })
      noteRestart(dir, now, 'Heartbeat stale', '/log', beat, 'frozen')
      now += 120
    }
    expect(frozenInRow(dir, beat)).toBe(FROZEN_BACKOFF_AFTER)
    expect(restartDue(dir, now, beat)).toMatchObject({ due: false, waitS: RESTART_BACKOFF_S[0] - 120 })
    now += RESTART_BACKOFF_S[0] - 120
    expect(restartDue(dir, now, beat)).toMatchObject({ due: true })
    noteRestart(dir, now, 'Heartbeat stale', '/log', beat, 'frozen')
    expect(restartDue(dir, now + RESTART_BACKOFF_S[0], beat).due).toBe(false)
    expect(restartDue(dir, now + RESTART_BACKOFF_S[1], beat).due).toBe(true)
    for (let i = 0; i < 5; i++) { now += 3600; noteRestart(dir, now, 'Heartbeat stale', '/log', beat, 'frozen') }
    expect(restartDue(dir, now + RESTART_BACKOFF_S.at(-1)! - 1, beat).due).toBe(false)
    // The last restart's daemon beat: the count is 0, and a restart is due at once.
    expect(frozenInRow(dir, now + 30)).toBe(0)
    expect(restartDue(dir, now + 60, now + 30)).toMatchObject({ due: true })
  })
})

describe('beforeRestart: the record, the message and the decision', () => {
  const run = () => {
    const sent: string[] = [], logged: string[] = [], calls: string[] = []
    const d: TickDeps = { stateDir: dir, platform: 'discord', log: l => logged.push(l), send: async t => { sent.push(t); return undefined }, probes: probes(calls), paneDaemon: () => undefined }
    return { d, sent, logged, calls }
  }
  beforeEach(() => {
    // The step is this process's, so the daemon is too: a step is only read for the daemon that wrote it.
    writeFileSync(join(dir, 'daemon.pid'), `${process.pid}\n`)
    markBootStep(dir, 'loading hydra.toml', 1_000_000)
  })

  test('a daemon that froze before writing daemon.pid is found under its tmux session: its record and its step are taken', async () => {
    for (const filed of [undefined, '999999']) {   // no daemon.pid, or one naming a process that is gone
      rmSync(join(dir, 'daemon.pid'), { force: true })
      if (filed) writeFileSync(join(dir, 'daemon.pid'), `${filed}\n`)
      const { d, sent, calls } = run()
      d.paneDaemon = () => process.pid
      rmSync(join(dir, 'freeze-episode.json'), { force: true })
      expect(await beforeRestart(d, { kind: 'frozen', cause: 'No heartbeat after 400s' }, null, 1000)).toBe(true)
      expect(calls).toEqual([`sample ${process.pid}`, `lsof ${process.pid}`])
      expect(sent[0]).toContain('Boot step: loading hydra.toml')
    }
  })

  test('a frozen daemon: its record is taken, the operator is told the step and frames, and it is restarted', async () => {
    const { d, sent, logged, calls } = run()
    expect(await beforeRestart(d, { kind: 'frozen', cause: 'Heartbeat stale (368s > 300s)' }, 632, 1000)).toBe(true)
    expect(calls).toEqual([`sample ${process.pid}`, `lsof ${process.pid}`])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('Boot step: loading hydra.toml')
    expect(sent[0]).toContain('openat$NOCANCEL')
    expect(logged.join('\n')).toContain(`frozen daemon (pid ${process.pid}) at boot step "loading hydra.toml"`)
  })

  test("a step another daemon wrote (the last boot's) is not this one's: the message says none was recorded", async () => {
    writeFileSync(join(dir, 'daemon.pid'), '4242\n')
    const { d, sent } = run()
    await beforeRestart(d, { kind: 'frozen', cause: 'Heartbeat stale' }, 632, 1000)
    expect(sent[0]).toContain('Boot step: (none recorded)')
  })

  test('a spinning daemon: its record is taken, nobody is messaged; a missing one: neither', async () => {
    const spin = run()
    expect(await beforeRestart(spin.d, { kind: 'spinning', cause: 'Daemon CPU pinned' }, 990, 1000)).toBe(true)
    expect(spin.calls).toEqual([`sample ${process.pid}`, `lsof ${process.pid}`])
    expect(spin.sent).toEqual([])
    const gone = run()
    expect(await beforeRestart(gone.d, { kind: 'missing', cause: 'Daemon tmux session missing' }, 990, 1000)).toBe(true)
    expect(gone.calls).toEqual([])
    expect(existsSync(join(dir, 'freeze-episode.json'))).toBe(false)
  })

  test('while backing off: no restart, no record, no message', async () => {
    for (let i = 0; i < FROZEN_BACKOFF_AFTER; i++) noteRestart(dir, 1000 + i * 120, 'Heartbeat stale', '/log', 600, 'frozen')
    const { d, sent, calls, logged } = run()
    expect(await beforeRestart(d, { kind: 'frozen', cause: 'Heartbeat stale' }, 600, 1000 + FROZEN_BACKOFF_AFTER * 120)).toBe(false)
    expect(calls).toEqual([])
    expect(sent).toEqual([])
    expect(logged.at(-1)).toStartWith(`not restarting: ${FROZEN_BACKOFF_AFTER} restarts in a row froze`)
  })
})

describe('runTick: the verdict acted on', () => {
  const setup = (compiles = true) => {
    writeFileSync(join(dir, 'daemon.pid'), `${process.pid}\n`)
    markBootStep(dir, 'loading hydra.toml', 1_000_000)
    const sent: string[] = [], logged: string[] = [], calls: string[] = [], restarted: RestartReason[] = []
    const d: TickDeps = { stateDir: dir, platform: 'discord', log: l => logged.push(l), send: async t => { sent.push(t); return undefined }, probes: probes(calls), paneDaemon: () => undefined }
    const act = { compiles: async () => compiles, restart: async (r: RestartReason) => { restarted.push(r) } }
    return { d, act, sent, logged, calls, restarted }
  }
  const FROZEN: RestartReason = { kind: 'frozen', cause: 'Heartbeat stale (368s > 300s)' }

  test('frozen: logged, recorded, told once, restarted with its reason and heartbeat', async () => {
    const t = setup()
    expect(await runTick(t.d, FROZEN, 632, 1000, t.act)).toBe(true)
    expect(t.logged[0]).toBe('Heartbeat stale (368s > 300s), restarting daemon')
    expect(t.calls).toHaveLength(2)
    expect(t.sent).toHaveLength(1)
    expect(t.restarted).toEqual([FROZEN])
    // The replaced daemon's pid and step are gone before the new one starts: an early freeze of the new one reads as none recorded.
    expect(existsSync(join(dir, 'daemon.pid'))).toBe(false)
    expect(existsSync(join(dir, 'boot-step.json'))).toBe(false)
  })

  test('a build that does not compile: no record, no message, no restart, every tick', async () => {
    const t = setup(false)
    for (let i = 0; i < 3; i++) expect(await runTick(t.d, FROZEN, 632, 1000 + i * 120, t.act)).toBe(false)
    expect(t.calls).toEqual([])
    expect(t.sent).toEqual([])
    expect(t.restarted).toEqual([])
    expect(t.logged.filter(l => l.startsWith('COMPILE FAILED'))).toHaveLength(3)
  })

  test('beating: an episode the operator was told of closes with one message; null does nothing', async () => {
    const t = setup()
    await runTick(t.d, FROZEN, 632, 1000, t.act)
    expect(await runTick(t.d, null, 632, 1120, t.act)).toBe(false)
    expect(t.sent).toHaveLength(1)
    expect(await runTick(t.d, { kind: 'beating' }, 1200, 1240, t.act)).toBe(false)
    expect(t.sent.at(-1)).toStartWith('✅ hydra on discord is beating again')
    expect(existsSync(join(dir, 'freeze-episode.json'))).toBe(false)
  })
})

test('a restart for a daemon that is gone starts the frozen count again: a daemon dying at boot is not backed off', () => {
  const beat = 600
  for (let i = 0; i < FROZEN_BACKOFF_AFTER; i++) noteRestart(dir, 1000 + i * 120, 'Heartbeat stale', '/log', beat, 'frozen')
  expect(restartDue(dir, 1000 + FROZEN_BACKOFF_AFTER * 120, beat).due).toBe(false)
  noteRestart(dir, 1000 + FROZEN_BACKOFF_AFTER * 120, 'Daemon tmux session missing, starting', '/log', beat, 'missing')
  expect(frozenInRow(dir, beat)).toBe(1)
  expect(restartDue(dir, 1000 + (FROZEN_BACKOFF_AFTER + 1) * 120, beat).due).toBe(true)
})

test('the bot session is started only on a tick whose verdict is not a restart: none while the daemon is restarted, or held back from one', () => {
  expect(byteRevivalAllowed(null)).toBe(true)
  expect(byteRevivalAllowed({ kind: 'beating' })).toBe(true)
  for (const kind of ['missing', 'frozen', 'spinning'] as const) expect(byteRevivalAllowed({ kind, cause: 'x' })).toBe(false)
})

test("the log line adds the action to the cause; the operator's alert shows the cause alone", () => {
  expect(reasonLine({ kind: 'missing', cause: 'Daemon tmux session missing' })).toBe('Daemon tmux session missing, starting')
  expect(reasonLine({ kind: 'spinning', cause: 'Daemon CPU pinned' })).toBe('Daemon CPU pinned, restarting daemon')
  expect(freezeAlertText('discord', { why: 'Heartbeat stale (368s > 300s)', frames: [], restart: 'is restarting it' })).toStartWith('⚠️ hydra on discord froze (Heartbeat stale (368s > 300s)), so')
})

test('a record that is written is reported even when an old one cannot be pruned', () => {
  mkdirSync(join(dir, 'freezes', 'freeze-0000-old.txt'), { recursive: true })   // a directory: unlinkSync refuses it
  for (let i = 1; i <= FREEZE_RECORDS_KEPT; i++) writeFileSync(join(dir, 'freezes', `freeze-0001-${i}.txt`), '')
  const r = captureFreeze(dir, 4242, Date.UTC(2026, 11, 4, 4, 30), { sample: () => '', lsof: () => '' })
  expect(r.error).toBeUndefined()
  expect(r.path && existsSync(r.path)).toBe(true)
})

test('an alert that went out but could not be recorded says so in the log', async () => {
  const logged: string[] = []
  await noteFreeze(dir, 1000, 'frozen', async () => {
    rmSync(join(dir, 'freeze-episode.json'), { force: true })
    mkdirSync(join(dir, 'freeze-episode.json', 'x'), { recursive: true })   // the next write cannot replace it
    return undefined
  }, l => logged.push(l))
  expect(logged).toEqual([`told the operator of the freeze, but could not record it in ${dir}: the next tick may tell them again`])
})

test('the daemon under a tmux pane: the bun process among its descendants, wherever the shell put it', () => {
  const ps = ['  100     1 -zsh', '  101   100 /bin/sh', '  102   101 /Users/x/.bun/bin/bun', '  103   101 tee', '  200     1 /Users/x/.bun/bin/bun'].join('\n')
  expect(daemonInPane(100, ps)).toBe(102)        // a grandchild, not the other bun
  expect(daemonInPane(102, ps)).toBe(102)        // the pane runs bun itself
  expect(daemonInPane(103, ps)).toBeUndefined()  // nothing under it
})

test("the first boot step is written before the daemon's modules load, and only when daemon.ts is the entry point", () => {
  const first = join(import.meta.dir, '..', '..', 'infra', 'boot-first.ts')
  const entry = join(dir, 'daemon.ts')
  writeFileSync(entry, `import ${JSON.stringify(first)}\nawait new Promise(() => {})\n`)   // then hangs, as a frozen import would
  const other = join(dir, 'other.ts')
  writeFileSync(other, `import ${JSON.stringify(first)}\n`)
  const env = { ...process.env, HYDRA_STATE_DIR: dir }
  Bun.spawnSync(['bun', other], { env })
  expect(existsSync(join(dir, 'boot-step.json'))).toBe(false)
  const p = Bun.spawn(['bun', entry], { env })
  for (let i = 0; i < 100 && !existsSync(join(dir, 'boot-step.json')); i++) Bun.sleepSync(50)
  p.kill('SIGKILL')
  expect(JSON.parse(readFileSync(join(dir, 'boot-step.json'), 'utf8'))).toMatchObject({ step: 'loading modules', pid: p.pid })
})

test('an idle event loop innermost is said as stopped beating, not frozen', () => {
  const text = freezeAlertText('discord', { why: 'Heartbeat stale (368s > 300s)', frames: ['uv_run (bun)', 'kevent64 (libsystem_kernel.dylib)'], restart: 'is restarting it' })
  expect(text).toStartWith('⚠️ hydra on discord stopped beating (Heartbeat stale (368s > 300s)): its event loop is idle')
  expect(freezeAlertText('discord', { why: 'x', frames: ['openat$NOCANCEL (libsystem_kernel.dylib)'], restart: 'r' })).toStartWith('⚠️ hydra on discord froze (x)')
})

// 4 Dec's shape, over the tick as lifecycle.ts runs it: every new daemon parks while its modules load, so it writes `loading modules`
// and never daemon.pid. Each restart's daemon is a new bun in a new pane. Before the pane search, only the pre-loop daemon was probed.
test('a boot loop of daemons that freeze before daemon.pid: each restart records the daemon it replaces, with its step; one message, no crash-loop alert', async () => {
  const T0 = 1_800_000_000, beatAt = T0 - 400   // the healthy daemon's last beat
  const sent: string[] = [], logged: string[] = [], probed: number[] = [], panes = [111], restartedAtMin: number[] = []
  const bootStep = (pid: number, atS: number) => writeFileSync(join(dir, BOOT_STEP_FILE), JSON.stringify({ step: 'loading modules', at: atS * 1000, pid }))
  writeFileSync(join(dir, 'daemon.pid'), '111\n')   // the frozen daemon's, a pid no process has
  bootStep(111, T0 - 500)
  let started = T0 - 600
  const d: TickDeps = { stateDir: dir, platform: 'discord', log: l => logged.push(l), send: async t => { sent.push(t); return undefined },
    probes: { sample: pid => { probed.push(pid); return REPORT }, lsof: () => '' }, paneDaemon: () => panes.at(-1) }
  for (let i = 0; i < 30; i++) {
    const now = T0 + i * 120
    const v = tickVerdict({ tmuxExists: () => true, heartbeatAgeS: () => now - beatAt, tmuxAgeS: () => now - started, networkUp: () => true, cpu: () => null }, 300)
    await runTick(d, v, beatAt, now, { compiles: async () => true, restart: async r => {
      noteRestart(dir, now, reasonLine(r), '/log', beatAt, r.kind)
      restartedAtMin.push(i * 2); started = now; panes.push(1000 + i)
      bootStep(1000 + i, now + 1)
    } })
  }
  // Each new daemon gets the no-heartbeat grace (the heartbeat on disk is not its own), then three frozen restarts start the back-off.
  expect(restartedAtMin).toEqual([0, 6, 12, 20, 36])
  expect(probed).toEqual(panes.slice(0, restartedAtMin.length))
  expect(logged.filter(l => l.includes('at boot step "loading modules"'))).toHaveLength(restartedAtMin.length)
  expect(sent).toHaveLength(1)
  expect(existsSync(join(dir, WATCHDOG_ALERT_FILE))).toBe(false)
})

describe('a hold while the platform API does not answer is bounded', () => {
  const setup = () => {
    const logged: string[] = [], restarted: RestartReason[] = []
    const d: TickDeps = { stateDir: dir, platform: 'discord', log: l => logged.push(l), send: async () => undefined, probes: probes(), paneDaemon: () => undefined }
    const act = { compiles: async () => true, restart: async (r: RestartReason) => { restarted.push(r) } }
    return { d, act, logged, restarted }
  }
  const HELD = { kind: 'held', restart: { kind: 'frozen', cause: 'No heartbeat after 400s' } } as const

  test(`logged once when it starts; the restart is made anyway once it has lasted ${NETWORK_HOLD_MAX_S / 60} min, and the next hold starts afresh`, async () => {
    const t = setup()
    for (let s = 0; s < NETWORK_HOLD_MAX_S; s += 120) expect(await runTick(t.d, HELD, null, 10_000 + s, t.act)).toBe(false)
    expect(t.logged).toEqual([`No heartbeat after 400s, but not restarting: the discord API did not answer. Restarting anyway if it still has not in ${NETWORK_HOLD_MAX_S / 60} min`])
    expect(await runTick(t.d, HELD, null, 10_000 + NETWORK_HOLD_MAX_S, t.act)).toBe(true)
    expect(t.restarted).toEqual([{ kind: 'frozen', cause: `No heartbeat after 400s; the discord API has not answered for ${NETWORK_HOLD_MAX_S / 60} min` }])
    expect(await runTick(t.d, HELD, null, 10_000 + NETWORK_HOLD_MAX_S + 120, t.act)).toBe(false)
    expect(t.logged.filter(l => l.includes('but not restarting'))).toHaveLength(2)
  })

  test('a tick that is not held ends the hold: the next one is logged and bounded from its own start', async () => {
    const t = setup()
    await runTick(t.d, HELD, null, 10_000, t.act)
    await runTick(t.d, null, null, 10_000 + NETWORK_HOLD_MAX_S - 120, t.act)
    expect(await runTick(t.d, HELD, null, 10_000 + NETWORK_HOLD_MAX_S, t.act)).toBe(false)
    expect(t.logged.filter(l => l.includes('but not restarting'))).toHaveLength(2)
    expect(t.restarted).toEqual([])
  })

  // The re-review's case: a daemon frozen at boot, then a network check that fails from the sixth tick on. Unbounded, it held for
  // the rest of the run with no restart and no log line.
  test('a boot loop whose network check starts failing keeps being restarted, at most every hold apart, and says why', async () => {
    const T0 = 1_800_000_000, beatAt = T0 - 400
    const logged: string[] = [], restartedAt: number[] = []
    let started = T0 - 600
    const d: TickDeps = { stateDir: dir, platform: 'discord', log: l => logged.push(l), send: async () => undefined, probes: probes(), paneDaemon: () => undefined }
    for (let i = 0; i < 60; i++) {
      const now = T0 + i * 120
      const v = tickVerdict({ tmuxExists: () => true, heartbeatAgeS: () => now - beatAt, tmuxAgeS: () => now - started, networkUp: () => i < 6, cpu: () => null }, 300)
      await runTick(d, v, beatAt, now, { compiles: async () => true, restart: async r => { noteRestart(dir, now, reasonLine(r), '/log', beatAt, r.kind); restartedAt.push(now); started = now } })
    }
    // Two restarts while the check answers; from minute 12 it fails, and each hold (the new daemon's 6 min of grace, then 30 min)
    // ends in a restart. Each hold is logged once.
    expect(restartedAt.map(t => (t - T0) / 60)).toEqual([0, 6, 42, 78, 114])
    expect(logged.filter(l => l.includes('but not restarting: the discord API did not answer'))).toHaveLength(3)
  })
})
