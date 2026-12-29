// The event loop probe, on an injected clock: a beat is fired by hand, and time moves only when a test moves it.
import { describe, expect, test } from 'bun:test'
import { createLoopWatch, LOOP_BEAT_MS, LOOP_RECENT_MS, RESUME_GAP_MS, STALL_ALERT_EVERY_MS, STALL_LOG_SPACING_MS, type LoopWatchOutlets } from '../loop-watch.js'

function setup(outlets: Partial<LoopWatchOutlets> = {}) {
  let now = 1_000_000
  let beat = () => {}
  const logs: string[] = []
  const alerts: string[] = []
  const resumes: Array<[number, number]> = []
  const watch = createLoopWatch({ now: () => now, every: f => { beat = f; return () => {} } })
  watch.start({
    alert: async text => { alerts.push(text); return true },
    log: line => logs.push(line),
    onResume: (gapMs, at) => resumes.push([gapMs, at]),
    ...outlets,
  })
  return {
    watch, logs, alerts, resumes, now: () => now,
    /** Time passes with the loop free, and the beat lands on time. */
    idle: (ms: number) => { now += ms; beat() },
    /** Time passes with the loop free, beat by beat. */
    quiet: (ms: number) => { for (let left = ms; left > 0; left -= LOOP_BEAT_MS) { now += LOOP_BEAT_MS; beat() } },
    /** A callback holds the loop for `ms`; the overdue beat runs the moment it lets go. */
    block: (name: string, ms: number) => { now += 100; watch.timed(name, () => { now += ms }); beat() },
    advance: (ms: number) => { now += ms },
  }
}

describe('loop watch: a stall names what held the loop', () => {
  test('a 6 s block inside timed(x) logs the stall and the callback that held it', () => {
    const t = setup()
    t.idle(LOOP_BEAT_MS)
    expect(t.logs).toEqual([])
    t.block('x', 6_000)
    expect(t.logs).toEqual(['daemon: event loop stalled 5600ms: held by x 6000ms\n'])
  })

  test('a stall with no timed work says its cause is unknown', () => {
    const t = setup()
    t.advance(1_500); t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1000ms: no timed work took 1ms or more, so the cause is unknown\n'])
    expect(t.watch.health().loopLastStall?.cause).toBe('no timed work took 1ms or more, so the cause is unknown')
  })

  test('timed work that ran for under half the stall only explains part of it', () => {
    const t = setup()
    t.advance(5_000)
    t.block('x', 300)
    expect(t.logs).toEqual(['daemon: event loop stalled 4900ms: timed work explains only 300ms: x 300ms\n'])
    expect(t.alerts[0]).toStartWith("⚠️ The daemon's event loop stalled for 4.9s. Timed work explains only 300ms of it (`x`).")
  })

  test('a slow callback from an earlier beat does not explain a later stall', () => {
    const t = setup()
    t.block('early', 300)
    t.advance(2_000); t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1500ms: no timed work took 1ms or more, so the cause is unknown\n'])
  })
})

describe('loop watch: worst lag', () => {
  test('takeWorstLagMs returns the worst lateness since the last call, then resets', () => {
    const t = setup()
    t.block('x', 1_400)
    t.idle(LOOP_BEAT_MS + 200)
    expect(t.watch.takeWorstLagMs()).toBe(1_000)
    expect(t.watch.takeWorstLagMs()).toBe(0)
    t.idle(LOOP_BEAT_MS + 30)
    expect(t.watch.takeWorstLagMs()).toBe(30)
    // health keeps the worst since start
    expect(t.watch.health().loopLagMaxMs).toBe(1_000)
  })

  test('health reports the last stall and what held it, as the log says it', () => {
    const t = setup()
    expect(t.watch.health()).toEqual({ loopLagMaxMs: 0 })
    t.block('vitals', 6_000)
    expect(t.watch.health().loopLastStall).toEqual({ ms: 5_600, at: new Date(1_006_100).toISOString(), cause: 'held by vitals 6000ms' })
  })

  test('recentWorstLagMs reads the worst of the last LOOP_RECENT_MS without taking it from the vitals header', () => {
    const watch = createLoopWatch({ now: () => 0, every: () => () => {} })
    expect(watch.recentWorstLagMs()).toBeNull() // not running: unmeasured, not calm
    const t = setup()
    t.block('vitals', 6_000)
    expect(t.watch.recentWorstLagMs()).toBe(5_600)
    expect(t.watch.recentWorstLagMs()).toBe(5_600)
    expect(t.watch.takeWorstLagMs()).toBe(5_600)
    expect(t.watch.recentWorstLagMs()).toBe(5_600)
    t.quiet(LOOP_RECENT_MS)
    expect(t.watch.recentWorstLagMs()).toBe(5_600)
    t.quiet(LOOP_BEAT_MS) // the block's beat leaves the window
    expect(t.watch.recentWorstLagMs()).toBe(0)
  })
})

describe('loop watch: a gap is not a stall', () => {
  test('a gap of RESUME_GAP_MS or more with no slow callback goes to onResume, which names it, and is not counted or alerted', () => {
    const t = setup()
    t.advance(99 * 60_000); t.idle(0)
    expect(t.logs).toEqual([])
    expect(t.resumes).toEqual([[99 * 60_000 - LOOP_BEAT_MS, t.now()]])
    t.advance(RESUME_GAP_MS + LOOP_BEAT_MS); t.idle(0)
    expect(t.resumes).toHaveLength(2)
    expect(t.watch.takeWorstLagMs()).toBe(0)
    expect(t.watch.health()).toEqual({ loopLagMaxMs: 0 })
    expect(t.alerts).toEqual([])
  })

  test('with no onResume, the watch logs the gap itself', () => {
    const t = setup({ onResume: undefined })
    t.advance(99 * 60_000); t.idle(0)
    expect(t.logs).toEqual([`daemon: event loop gap ${99 * 60_000 - LOOP_BEAT_MS}ms that no timed work explains (a sleep, or an untimed block)\n`])
  })

  test('a callback that runs on wake does not turn the sleep into a stall', () => {
    const t = setup()
    t.advance(99 * 60_000)
    t.block('x', 300)
    expect(t.resumes).toEqual([[99 * 60_000 + 100 - LOOP_BEAT_MS, t.now()]]) // the gap is what the callback does not explain
    expect(t.logs).toEqual([])
    expect(t.watch.takeWorstLagMs()).toBe(0)
    expect(t.alerts).toEqual([])
  })

  test('a gap that long which a callback explains is a stall, not a resume', () => {
    const t = setup()
    t.block('x', 70_000)
    expect(t.logs).toEqual(['daemon: event loop stalled 69600ms: held by x 70000ms\n'])
    expect(t.resumes).toEqual([])
    expect(t.watch.takeWorstLagMs()).toBe(69_600)
  })
})

describe('loop watch: rate limits', () => {
  test('stall lines are spaced; the stalls between are counted into the next line', () => {
    const t = setup()
    t.block('x', 1_500)
    t.block('x', 1_500)
    t.block('x', 1_500)
    expect(t.logs).toHaveLength(1)
    t.quiet(STALL_LOG_SPACING_MS)
    t.block('y', 2_000)
    expect(t.logs).toEqual([
      'daemon: event loop stalled 1100ms: held by x 1500ms\n',
      'daemon: event loop stalled 1600ms: held by y 2000ms; 2 more since the last line\n',
    ])
  })

  test('a 4 s stall inside the spacing window is still logged', () => {
    const t = setup()
    t.block('x', 1_500)
    t.block('vitals', 4_600)
    expect(t.logs).toEqual([
      'daemon: event loop stalled 1100ms: held by x 1500ms\n',
      'daemon: event loop stalled 4200ms: held by vitals 4600ms\n',
    ])
  })

  test('a stall over the alert threshold alerts the operator at most once an hour', () => {
    const t = setup()
    t.block('x', 3_000)
    expect(t.alerts).toEqual([])
    t.block('vitals', 6_000)
    expect(t.alerts).toEqual(["⚠️ The daemon's event loop stalled for 5.6s. `vitals` held it. Every connection waits while it is held, and a stall of 10s or more can drop Slack's live connection. Each stall is in the daemon log; this alert repeats at most once an hour."])
    t.advance(STALL_ALERT_EVERY_MS - 60_000); t.idle(0)
    t.block('vitals', 6_000)
    expect(t.alerts).toHaveLength(1)
    t.quiet(60_000)
    t.block('vitals', 6_000)
    expect(t.alerts).toHaveLength(2)
  })

  test('an alert that fails is logged, not thrown', async () => {
    const t = setup({ alert: async () => { throw new Error('gateway down') } })
    t.block('vitals', 6_000)
    await Promise.resolve(); await Promise.resolve()
    expect(t.logs.at(-1)).toBe('daemon: event loop stall alert failed: Error: gateway down\n')
  })
})

describe('loop watch: timed', () => {
  test('returns what fn returns, and times only an async fn\'s run up to its first await', async () => {
    const t = setup()
    const p = t.watch.timed('async', async () => { t.advance(50); await Promise.resolve(); t.advance(5_000); return 7 })
    t.idle(0)
    expect(t.logs).toEqual([])
    expect(await p).toBe(7)
  })

  test('a callback that throws is still timed, and the error reaches the caller', () => {
    const t = setup()
    expect(() => t.watch.timed('boom', () => { t.advance(1_500); throw new Error('boom') })).toThrow('boom')
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1000ms: held by boom 1500ms\n'])
  })
})

describe('loop watch: what held the loop, by owner and part', () => {
  test('many short runs of the same work in one beat are named together, with their total and count', () => {
    const t = setup()
    for (let i = 0; i < 60; i++) t.watch.timed('x', () => t.advance(30))
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1300ms: held by x 1800ms ×60\n'])
  })

  test('a stall inside a named callback says which parts of it took the time, each only its own', () => {
    const t = setup()
    t.watch.timed('session-health', () => {
      for (let i = 0; i < 60; i++) t.watch.metered('context %', () => { t.advance(2); t.watch.metered('tmux capture-pane', () => t.advance(30)) })
      t.advance(100)
    })
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1520ms: held by session-health 2020ms (tmux capture-pane 1800ms ×60 max 30ms, context % 120ms ×60 max 2ms, own code 100ms)\n'])
    expect(t.alerts).toEqual([])
  })

  test('one long wait and many short ones with the same total read apart: a part says its slowest run', () => {
    const line = (waits: number[]) => {
      const t = setup()
      t.watch.timed('cli list', () => { for (const ms of waits) t.watch.metered('claude status files', () => t.advance(ms)) })
      t.idle(0)
      return t.logs[0]
    }
    expect(line([1_490, ...Array(10).fill(1)])).toContain('(claude status files 1500ms ×11 max 1490ms)')
    expect(line(Array(100).fill(15))).toContain('(claude status files 1500ms ×100 max 15ms)')
  })

  test('work after an await is still charged to the timed work that started it', async () => {
    const t = setup()
    await t.watch.timed('cli list', async () => {
      t.advance(5)
      await Promise.resolve()
      for (let i = 0; i < 60; i++) t.watch.metered('tmux capture-pane', () => t.advance(25))
    })
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1005ms: held by cli list 1505ms (tmux capture-pane 1500ms ×60 max 25ms, own code 5ms)\n'])
  })

  test('work after an await that lands in a later beat is charged to its owner without a count it does not have', async () => {
    const t = setup()
    let resume = () => {}
    const p = t.watch.timed('cli list', async () => {
      await new Promise<void>(r => { resume = r })
      for (let i = 0; i < 60; i++) t.watch.metered('tmux capture-pane', () => t.advance(25))
    })
    t.idle(LOOP_BEAT_MS)
    resume(); await p
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1000ms: held by cli list 1500ms (tmux capture-pane 1500ms ×60 max 25ms)\n'])
  })

  test('"explains only" adds up every owner, not only the two it names', () => {
    const t = setup()
    t.advance(5_000)
    for (const name of ['a', 'b', 'c']) t.watch.timed(name, () => t.advance(300))
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 5400ms: timed work explains only 900ms: a 300ms; b 300ms; and 1 more\n'])
  })

  test('timed work that holds the loop only together says so, and never claims more than it explains', () => {
    const t = setup()
    for (const name of ['a', 'b', 'c']) t.watch.timed(name, () => t.advance(2_000))
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 5500ms: held by timed work together, 6000ms in all: a 2000ms; b 2000ms; and 1 more\n'])
    expect(t.alerts[0]).toStartWith("⚠️ The daemon's event loop stalled for 5.5s. Timed work held it together: `a`, `b` and 1 more.")
  })

  test('"held by" weighs an owner against the whole beat its charges cover, not the lateness alone', () => {
    const t = setup()
    t.advance(1_000)
    t.watch.timed('x', () => t.advance(500))
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1000ms: timed work explains only 500ms: x 500ms\n'])
  })

  test('two requests in flight at once are each charged their own work; the nearest timed work names it', async () => {
    const t = setup()
    const a = t.watch.timed('bridge cli', () => t.watch.timed('cli list', async () => { await Promise.resolve(); t.watch.metered('tmux capture-pane', () => t.advance(1_200)) }))
    const b = t.watch.timed('bridge tool_call', async () => { await Promise.resolve(); t.watch.metered('tmux capture-pane', () => t.advance(300)) })
    await Promise.all([a, b])
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1000ms: held by cli list 1200ms (tmux capture-pane 1200ms); also bridge tool_call 300ms (tmux capture-pane 300ms)\n'])
  })

  test('a part metered outside any timed work is named by itself', () => {
    const t = setup()
    for (let i = 0; i < 50; i++) t.watch.metered('tmux has-session', () => t.advance(30))
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1000ms: held by tmux has-session 1500ms ×50 max 30ms\n'])
  })

  test('a part metered outside any timed work says its slowest run too', () => {
    const t = setup()
    for (const ms of [5_000, ...Array(50).fill(1)]) t.watch.metered('claude status files', () => t.advance(ms))
    t.idle(0)
    expect(t.logs[0]).toContain('held by claude status files 5050ms ×51 max 5000ms')
  })

  test('the work of one beat does not explain the next', () => {
    const t = setup()
    t.watch.timed('x', () => t.advance(400))
    t.idle(0)
    t.advance(1_500); t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1000ms: no timed work took 1ms or more, so the cause is unknown\n'])
  })

  test('metered returns or throws what its work does, and is charged either way', () => {
    const t = setup()
    expect(t.watch.metered('tmux list-sessions', () => 'out')).toBe('out')
    expect(() => t.watch.metered('tmux has-session', () => { t.advance(1_600); throw new Error('no server') })).toThrow('no server')
    t.idle(0)
    expect(t.logs).toEqual(['daemon: event loop stalled 1100ms: held by tmux has-session 1600ms\n'])
  })
})

describe('loop watch: working or waiting', () => {
  function withUsage() {
    let usage = { cpuMs: 0, pageIns: 0 }
    let now = 1_000_000
    let beat = () => {}
    const logs: string[] = []
    const alerts: string[] = []
    const watch = createLoopWatch({ now: () => now, every: f => { beat = f; return () => {} }, usage: () => usage })
    watch.start({ alert: async text => { alerts.push(text); return true }, log: line => logs.push(line) })
    return { watch, logs, alerts, beat: () => beat(), advance: (ms: number, cpuMs: number, pageIns = 0) => { now += ms; usage = { cpuMs: usage.cpuMs + cpuMs, pageIns: usage.pageIns + pageIns } } }
  }

  test("each stall says the process's own CPU time across the beat, and its page-ins when there were any", () => {
    const t = withUsage()
    t.watch.timed('cli list', () => t.watch.metered('tmux capture-pane', () => t.advance(1_600, 30)))
    t.beat()
    for (let i = 0; i < 30; i++) { t.advance(LOOP_BEAT_MS, 0); t.beat() }
    t.advance(1_700, 1_650); t.beat()
    expect(t.logs).toEqual([
      'daemon: event loop stalled 1100ms (cpu 30ms): held by cli list 1600ms (tmux capture-pane 1600ms)\n',
      'daemon: event loop stalled 1200ms (cpu 1650ms): no timed work took 1ms or more, so the cause is unknown\n',
    ])
    expect(t.watch.health().loopLastStall).toMatchObject({ cpuMs: 1_650, pageIns: 0, cause: 'no timed work took 1ms or more, so the cause is unknown' })
  })

  test('with no part at half of the time, the alert names the largest one', () => {
    const t = withUsage()
    t.watch.timed('cli list', () => { for (const [name, ms] of [['transcript tail', 1_800], ['claude status files', 2_000], ['transcript path', 1_200]] as const) t.watch.metered(name, () => t.advance(ms, 2)) })
    t.beat()
    expect(t.alerts[0]).toContain('`cli list` held it, the longest part in claude status files. The daemon was mostly waiting')
  })

  test('an owner whose own code took the longest has no part named in the alert', () => {
    const t = withUsage()
    t.watch.timed('cli list', () => { t.advance(5_000, 2); t.watch.metered('transcript tail', () => t.advance(50, 2)) })
    t.beat()
    expect(t.logs[0]).toContain('(own code 5000ms, transcript tail 50ms)')
    expect(t.alerts[0]).toContain('`cli list` held it. The daemon was mostly waiting')
  })

  test('the alert tells a person what held the loop, and whether the daemon was working or waiting', () => {
    const t = withUsage()
    t.watch.timed('session-health', () => { for (let i = 0; i < 60; i++) t.watch.metered('tmux capture-pane', () => t.advance(90, 2, 1)) })
    t.beat()
    expect(t.logs).toEqual(['daemon: event loop stalled 4900ms (cpu 120ms, 60 page-ins): held by session-health 5400ms (tmux capture-pane 5400ms ×60 max 90ms)\n'])
    expect(t.alerts).toEqual(["⚠️ The daemon's event loop stalled for 4.9s. `session-health` held it, most of the time in tmux capture-pane (60 calls). The daemon was mostly waiting: it used 120ms of CPU and read 60 pages back from disk. Every connection waits while it is held, and a stall of 10s or more can drop Slack's live connection. Each stall is in the daemon log; this alert repeats at most once an hour."])
  })
})

describe('loop watch: a sleep is told from a stall as before', () => {
  test('many short timed runs do not add up to explain a gap: it is still a resume', () => {
    const t = setup()
    t.advance(70_000)
    for (let i = 0; i < 100; i++) t.watch.timed('x', () => t.advance(240))
    t.idle(0)
    expect(t.resumes).toEqual([[70_000 + 24_000 - LOOP_BEAT_MS, t.now()]])
    expect(t.logs).toEqual([])
  })

  test('nested runs are not summed: the slowest single run explains the gap, and parts explain nothing of their own', () => {
    const t = setup()
    t.advance(70_000)
    expect(t.watch.pendingGap(t.now())).not.toBeNull()
    t.watch.timed('outer', () => t.watch.timed('inner', () => t.watch.metered('tmux capture-pane', () => t.advance(20_000))))
    // Summed (outer + inner + part), 60 s would be explained and the gap would read as a stall.
    expect(t.watch.pendingGap(t.now())).toEqual({ from: t.now() - (70_000 - LOOP_BEAT_MS), to: t.now() })
    t.idle(0)
    expect(t.resumes).toEqual([[70_000 - LOOP_BEAT_MS, t.now()]])
    expect(t.logs).toEqual([])
  })
})
